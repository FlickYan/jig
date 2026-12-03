import { EventEmitter } from "node:events";
import { BusyError, type Listener, Pool, type PoolStats, redactUrl, type Row } from "./pg.ts";
import {
  type Answer,
  type Approval,
  type ApprovalRequest,
  type Caps,
  type ClaimTerms,
  type Changes,
  type Cap,
  CAPS,
  COUNT_PENDING,
  COUNT_TASKS,
  type Counts,
  countsOf,
  type DatabasePool,
  ENDED,
  type Idempotency,
  IDEMPOTENCY_MS,
  type Given,
  isoDay,
  json,
  newTaskId,
  type Outcome,
  periods,
  type Refusal,
  type Replay,
  refusal,
  spentOf,
  slimSpec,
  type Standing,
  type Store,
  TASK_COLUMNS,
  longColumns,
  type Task,
  type TaskSpec,
  type TaskStatus,
  type TasksQuery,
  type Tenant,
  toApproval,
  toGiven,
  toTask,
  USAGE_SUMS,
  type UsageQuery,
  type UsageRow,
  usageKeys,
  usageRows,
} from "./store.ts";

// The task service's state in Postgres (pg.ts), which several replicas of the service share. Claims count
// the running tasks under a lock the database holds for the transaction, so two replicas can't both take
// the last slot. Every change another replica may wait on is announced with NOTIFY in the statement that
// makes it: an event stored or a task ended on jig_events, a cancel asked for on jig_cancel, an approval
// answered on jig_approvals.

const EVENTS = "jig_events";
const CANCELS = "jig_cancel";
const APPROVALS = "jig_approvals";
// pg_advisory_xact_lock's keys: claims, and migrations (so two replicas starting at once don't both run them).
const CLAIM_LOCK = 7_366_000_001;
const MIGRATE_LOCK = 7_366_000_002;
// Retention's: one replica purges at a time (pg_try_advisory_xact_lock; the others leave it to that one).
const RETAIN_LOCK = 7_366_000_003;
// With a tenant's hashtext, a lock of its own on its new tasks: two 32-bit keys, a key space apart from the above.
const CREATE_LOCK = 7366;

// Each entry moves the schema one version on (jig_schema counts them). Never edit one that has shipped:
// add another. JSON is kept as `json`, which holds the text as it came, or as text: jsonb would turn away
// a "\u0000" in a command's output. json's operators (->>, json_extract_path) turn one away too, and half a
// surrogate pair ("\ud800"), anywhere in the document, so no statement applies one to a document a tenant
// or a run wrote.
const MIGRATIONS = [
  `CREATE TABLE tenants (id text PRIMARY KEY, limits json NOT NULL);
   CREATE TABLE api_keys (hash text PRIMARY KEY, tenant text NOT NULL REFERENCES tenants (id));
   CREATE TABLE tasks (
     n bigserial UNIQUE, id text PRIMARY KEY, tenant text NOT NULL REFERENCES tenants (id), prompt text NOT NULL, spec json NOT NULL,
     status text NOT NULL, exit_code integer, stop text, error text,
     created timestamptz NOT NULL, started timestamptz, ended timestamptz, stats json, usage json, cost double precision,
     owner text, lease_until timestamptz, cancel_requested boolean NOT NULL DEFAULT false);
   CREATE INDEX tasks_by_tenant ON tasks (tenant, n);
   CREATE INDEX tasks_queue ON tasks (tenant, status, n);
   CREATE INDEX tasks_by_status ON tasks (status);
   CREATE TABLE events (task text NOT NULL REFERENCES tasks (id), seq integer NOT NULL, json text NOT NULL, PRIMARY KEY (task, seq));`,
  // The approvals a task's jig asked for, and their answers: the API's (api_*), which only an answer
  // through the API sets and jig is given, and the record (decision to decided_at), which jig's own
  // approval event replaces.
  `CREATE TABLE approvals (
     n bigserial UNIQUE, task text NOT NULL REFERENCES tasks (id), id text NOT NULL, step integer, tool text NOT NULL, description text NOT NULL,
     requested_at timestamptz NOT NULL, api_decision text, api_always boolean, api_at timestamptz,
     decision text, always boolean, decided_by text, decided_at timestamptz, PRIMARY KEY (task, id));`,
  // The usage ledger: a row per ended task, for quotas and billing, which sum it by tenant and UTC day
  // rather than read every task. Tasks that ended before it have none.
  `CREATE TABLE usage (
     task text PRIMARY KEY REFERENCES tasks (id), tenant text NOT NULL, day text NOT NULL, model text NOT NULL, status text NOT NULL,
     input bigint NOT NULL, output bigint NOT NULL, cache_read bigint NOT NULL, cache_write bigint NOT NULL, cost_usd double precision NOT NULL, seconds double precision NOT NULL);
   CREATE INDEX usage_by_tenant ON usage (tenant, day);
   CREATE INDEX tasks_by_created ON tasks (tenant, created);`,
  // The replicas up, each until its heartbeat runs out, which the metrics count.
  `CREATE TABLE replicas (id text PRIMARY KEY, seen_until timestamptz NOT NULL);`,
  // Every tenant's usage over a range of days (the admin's report) reads the ledger by day alone.
  `CREATE INDEX usage_by_day ON usage (day);`,
  // A task's model, for the ledger, which read it from the spec: an error (22P05) for a spec holding "\u0000",
  // in the statement ending the task and so for every task that statement ended. The operator refuses half a
  // surrogate pair too (22P02), and other escapes in a database that isn't UTF8, so the backfill reads only
  // specs with no "\u" escape at all: one refusal would fail the migration, and the service couldn't start.
  // JSON.stringify writes that escape for control characters and lone surrogates alone, so few specs have
  // one; those keep no model here (their ledger rows say ''). chr(92) is the backslash, however the session
  // reads strings. Only the tasks that haven't ended are backfilled, as the ledger has the others' rows
  // already: an update of every row would rewrite the table under the lock the new column takes, for longer
  // than a query may take on a table of millions.
  `ALTER TABLE tasks ADD COLUMN model text;
   UPDATE tasks SET model = spec->>'model' WHERE status IN ('queued', 'running') AND strpos(spec::text, chr(92) || 'u') = 0;`,
  // The last text a run wrote, kept on its task: its events may be dropped past the caps, or be many pages.
  `ALTER TABLE tasks ADD COLUMN result text;
   ALTER TABLE tasks ADD COLUMN result_truncated boolean NOT NULL DEFAULT false;`,
  // The Idempotency-Keys of creates, each with its body's hash and the task it made. A table of its own, so
  // adding it locks and scans nothing of tasks. No foreign key to tasks: it would take a lock on tasks to
  // add, and a key's row may outlive its task or go before it (a key whose task is gone is as one never used).
  `CREATE TABLE idempotency (tenant text NOT NULL, key text NOT NULL, hash text NOT NULL, task text NOT NULL, created timestamptz NOT NULL, PRIMARY KEY (tenant, key));
   CREATE INDEX idempotency_by_created ON idempotency (created)`,
  // When a task's content was deleted (Store.purge). The index holds only the ended tasks that still have
  // theirs, in the order they ended, so retention's look for the next ones doesn't read the purged. Both
  // may be there already: made by hand ahead of the upgrade, on a large table (docs/server.md).
  `ALTER TABLE tasks ADD COLUMN IF NOT EXISTS purged timestamptz;
   CREATE INDEX IF NOT EXISTS tasks_unpurged ON tasks (ended) WHERE purged IS NULL AND ended IS NOT NULL`,
  // The files a run handed back (its last outputs event). A nullable column with no default: Postgres changes
  // its catalog only, and no row is rewritten or read. A replica of the version before neither names it in an
  // insert nor sets it as a task ends, so it stays null for the tasks it ends. json, as the spec: a run wrote
  // it, so no statement applies an operator to it.
  `ALTER TABLE tasks ADD COLUMN outputs json`,
];

/** The statement's rows, each announced as a task that ended (its id and status columns). */
const NOTIFY_DONE = `SELECT id, pg_notify('${EVENTS}', json_build_object('task', id, 'done', status)::text) FROM done`;
const IDS = "SELECT json_array_elements_text($1::json)";

/**
 * Whether a task still takes events and approvals: not once it has ended (so nor once it is purged). A run's
 * own are all written before its outcome is; one that comes after is from a replica that lost its lease on
 * the task (frozen, or cut off from the database, for longer than a lease), which another ended, and whose
 * streams have said done.
 */
const TAKES = "ended IS NULL AND purged IS NULL";
/**
 * A CTE with the task an approval is for ($1), if it still takes them: none for a task that ended, so
 * nothing is stored for it, silently, as for one already kept. FOR KEY SHARE is the lock the insert's
 * foreign key takes on the task anyway: a purge (FOR UPDATE) waits for it, and so does the end of a task
 * whose lease ran out (expire), and it for them, and it then sees the task ended; a renewal of the task's
 * lease doesn't wait for it, as it would for FOR SHARE, nor does its own replica's end of it (finish), which
 * comes after the run's writes.
 */
const LIVE = `live AS (SELECT id FROM tasks WHERE id = $1 AND ${TAKES} FOR KEY SHARE)`;
/** What a purge leaves of a task's row, but for its spec: see Store.purge. */
const BLANK = "prompt = '', error = NULL, stats = NULL, result = NULL, result_truncated = false, outputs = NULL";

/** What a statement that ends tasks returns of each, for the ledger: the model from its column, not the spec. */
// A task a replica of the version before made meanwhile has no model column: its spec is read, where it can be.
const DONE = `${ENDED}, coalesce(model, CASE WHEN strpos(spec::text, chr(92) || 'u') = 0 THEN spec->>'model' END) AS model`;

/**
 * A CTE that writes the ledger's rows for the tasks in `done` (RETURNING DONE), in the statement that ends
 * them, so in its transaction; `spent` is the SQL of input, output, cache_read, cache_write and cost_usd.
 */
const ledger = (spent = "0, 0, 0, 0, 0") =>
  `ledger AS (INSERT INTO usage (task, tenant, day, model, status, input, output, cache_read, cache_write, cost_usd, seconds)
     SELECT id, tenant, to_char(ended AT TIME ZONE 'UTC', 'YYYY-MM-DD'), coalesce(model, ''), status, ${spent}, coalesce(extract(epoch FROM ended - started), 0)
     FROM done ON CONFLICT DO NOTHING)`;

/** What a tenant has used of each cap, as createTask counts it and standing reports it: $1 the tenant, then the period's bounds. */
const USED: Record<Cap, string> = {
  maxQueued: "SELECT count(*) FROM tasks WHERE tenant = $1 AND status = 'queued'",
  tasksPerDay: "SELECT count(*) FROM tasks WHERE tenant = $1 AND created >= $2 AND created < $3",
  usdPerDay: "SELECT coalesce(sum(cost_usd), 0) FROM usage WHERE tenant = $1 AND day = $2",
  usdPerMonth: "SELECT coalesce(sum(cost_usd), 0) FROM usage WHERE tenant = $1 AND day >= $2 AND day < $3",
};
/** `sql` with its parameters after $1 numbered `by` higher, to stand in one statement with the others. */
const shifted = (sql: string, by: number) => sql.replace(/\$([2-9])/g, (_, n: string) => `$${Number(n) + by}`);
/** The five counts of a standing in one statement, so in one snapshot: $1 the tenant, $2 to $6 the periods' bounds. */
const STANDING = `SELECT (${USED.maxQueued}) AS queued, (SELECT count(*) FROM tasks WHERE tenant = $1 AND status = 'running') AS running,
  (${USED.tasksPerDay}) AS tasks_today, (${shifted(USED.usdPerDay, 2)}) AS usd_today, (${shifted(USED.usdPerMonth, 3)}) AS usd_this_month`;

/** A sum of USD to the nanodollar, as roundUsd rounds it: the figure a refusal reports is the one the insert was decided by. */
const nano = (usd: string) => `floor((${usd}) * 1e9 + 0.5) / 1e9`;
/** The columns a create gives a task; the rest are their defaults. */
const NEW_TASK = "id, tenant, prompt, spec, model, status, created";

/**
 * A create with an Idempotency-Key, after the tenant's lock is taken: the key's row ($1 the tenant, $2 the
 * key) is deleted if it has run out (made at $3 or before) or its task is gone, so the key is free again,
 * and what is left for the admission to find is a key that holds. Committed with a refusal too.
 */
const STALE_KEY = "DELETE FROM idempotency i WHERE tenant = $1 AND key = $2 AND (created <= $3 OR NOT EXISTS (SELECT 1 FROM tasks WHERE id = i.task))";

/**
 * A create, after the tenant's lock is taken (and STALE_KEY, with a key): the statement and its parameters.
 * One statement, so one snapshot, and a statement of its own after the lock's, so it sees what the create
 * before this one committed. It answers one row:
 *  - `used`: what the tenant has used of each cap that is set, a column by the cap's name, as USED counts
 *    it. Only those: the statement is planned under the lock, each time, and each count is work under it.
 *  - `admitted`: the task, made if the tenant is under every one of them, or the row's task columns null.
 *  - with a key, `replay`: the task the key made, if it holds, `replayed` its body's hash. No task is made
 *    then, whatever the counts say: a retry of a create that was made isn't a new one for the queue or the
 *    quotas. Else `kept` records the key with the task admitted. Not an upsert: a key already there would
 *    be a fault in the above, and fails the create, task and all.
 */
function admission(tenant: string, id: string, { prompt, ...rest }: TaskSpec, caps: Caps, idem?: Idempotency): [string, unknown[]] {
  const params: unknown[] = [tenant];
  const $ = (value: unknown) => `$${params.push(value)}`;
  /** One of USED's statements with its bounds, $2 on, as parameters of this one. */
  const bound = (sql: string, ...bounds: unknown[]) => sql.replace(/\$([2-9])/g, (_, n: string) => $(bounds[Number(n) - 2]));
  const { day, dayStart, nextDay, monthStart, nextMonth } = periods(caps.now);
  const counts: Record<Cap, () => string> = {
    maxQueued: () => `(${USED.maxQueued})`,
    tasksPerDay: () => `(${bound(USED.tasksPerDay, dayStart, nextDay)})`,
    usdPerDay: () => nano(bound(USED.usdPerDay, day)),
    usdPerMonth: () => nano(bound(USED.usdPerMonth, isoDay(monthStart), isoDay(nextMonth))),
  };
  const set = CAPS.filter((cap) => caps[cap] !== undefined);
  const used = `used AS (SELECT ${set.map((cap) => `${counts[cap]()} AS "${cap}"`).join(", ")})`;
  const under = set.map((cap) => `"${cap}" < ${$(caps[cap])}::float8`);
  // Created at the caps' `now`, the clock the quotas' days are read from, so it is counted on the day they say.
  const now = $(caps.now);
  const task = `SELECT ${$(id)}::text, $1::text, ${$(prompt)}::text, ${$(json(rest))}::json, ${$(rest.model ?? null)}::text, 'queued', ${now}::timestamptz FROM used`;
  if (!idem) {
    const admitted = `admitted AS (INSERT INTO tasks (${NEW_TASK}) ${task} WHERE ${under.join(" AND ") || "true"} RETURNING *)`;
    return [`WITH ${used}, ${admitted} SELECT used.*, admitted.* FROM used LEFT JOIN admitted ON true`, params];
  }
  const replay = `replay AS (SELECT i.hash AS replayed, t.* FROM idempotency i JOIN tasks t ON t.id = i.task WHERE i.tenant = $1 AND i.key = ${$(idem.key)})`;
  const admitted = `admitted AS (INSERT INTO tasks (${NEW_TASK}) ${task} WHERE ${[...under, "NOT EXISTS (TABLE replay)"].join(" AND ")} RETURNING *)`;
  const kept = `kept AS (INSERT INTO idempotency (tenant, key, hash, task, created) SELECT $1, ${$(idem.key)}::text, ${$(idem.hash)}::text, id, ${now} FROM admitted)`;
  return [`WITH ${replay}, ${used}, ${admitted}, ${kept} SELECT used.*, task.* FROM used LEFT JOIN (TABLE replay UNION ALL SELECT NULL, * FROM admitted) task ON true`, params];
}

/**
 * A claim, after the claims' lock is taken: the running tasks counted, and the tenant's ($1) oldest queued
 * task made running if fewer run than the service's cap ($4) and fewer of the tenant's than its own ($5).
 * One row: the counts, and the task if one was claimed. A statement of its own, after the lock's, so it sees
 * what the claim before this one committed. SKIP LOCKED passes over a task a cancel is changing meanwhile,
 * rather than waiting for it.
 */
const CLAIM = `WITH running AS (SELECT count(*) AS total, count(*) FILTER (WHERE tenant = $1) AS mine FROM tasks WHERE status = 'running'),
  claimed AS (
    UPDATE tasks SET status = 'running', started = now(), owner = $2, lease_until = now() + $3 * interval '1 millisecond', cancel_requested = false
    WHERE id = (SELECT id FROM tasks WHERE tenant = $1 AND status = 'queued' AND (SELECT total < $4 AND mine < $5 FROM running) ORDER BY n LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *)
  SELECT running.total, running.mine, claimed.* FROM running LEFT JOIN claimed ON true`;

/** The most events one statement writes: three parameters each, of the 65,535 a statement may have. */
const EVENT_BATCH = 1000;

export class PostgresStore implements Store {
  readonly changes: Changes = new EventEmitter().setMaxListeners(0);
  private pool: Pool;
  private listener: Listener;
  private region?: string;
  /** The events to write together (addEvent), and whether a batch of them is being written. */
  private pending: { task: string; seq: number; json: string; stored: (taken: boolean) => void; failed: (err: unknown) => void }[] = [];
  private flushing = false;
  /** What is made a few at a time in this process (turn, below): how many more may begin, and those that wait to. */
  private lines = new Map<string, { free: number; waiting: { go: () => void; timer?: NodeJS.Timeout }[] }>();

  private constructor(pool: Pool, listener: Listener, region?: string) {
    this.pool = pool;
    this.listener = listener;
    this.region = region;
    listener.on("notification", (channel: string, payload: string) => {
      let message: { task?: unknown; seq?: unknown; done?: unknown; id?: unknown };
      try {
        message = JSON.parse(payload);
      } catch {
        return;
      }
      if (typeof message.task !== "string") return;
      if (channel === EVENTS && typeof message.seq === "number") this.changes.emit("event", message.task, message.seq);
      else if (channel === EVENTS && typeof message.done === "string") this.changes.emit("done", message.task, message.done);
      else if (channel === CANCELS) this.changes.emit("cancel", message.task);
      else if (channel === APPROVALS && typeof message.id === "string") this.changes.emit("approval", message.task, message.id);
    });
    // What was announced while it was away is missed: whoever waits looks again.
    listener.on("connected", () => this.changes.emit("resync"));
  }

  /**
   * Connects, moves the schema on to this version's and starts listening; with a region, its tasks' ids
   * carry it. `options` size the pool (the config's databasePool).
   */
  static async open(url: string, region?: string, options: DatabasePool = {}): Promise<PostgresStore> {
    let pool: Pool | undefined;
    try {
      // Only these two, whatever else a caller's object holds: the query timeout stays the pool's own.
      const { max, acquireTimeoutMs } = options;
      pool = new Pool(url, { max, acquireTimeoutMs });
      await migrate(pool);
      const listener = pool.listen([EVENTS, CANCELS, APPROVALS]);
      await listener.ready;
      return new PostgresStore(pool, listener, region);
    } catch (err) {
      await pool?.close();
      // The URL's password stays out of the message.
      throw new Error(`Couldn't open the database ${redactUrl(url)}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  get live(): boolean {
    return this.listener.live;
  }

  async putTenant(tenant: Tenant, keyHashes: string[]): Promise<void> {
    await this.pool.transaction(async (db) => {
      await db.query("INSERT INTO tenants (id, limits) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET limits = excluded.limits", [tenant.id, json(tenant.limits)]);
      await db.query("DELETE FROM api_keys WHERE tenant = $1", [tenant.id]);
      await db.query(`INSERT INTO api_keys (hash, tenant) SELECT hash, $2 FROM (${IDS} AS hash) AS keys ON CONFLICT (hash) DO UPDATE SET tenant = excluded.tenant`, [json([...new Set(keyHashes)]), tenant.id]);
    });
  }

  async tenant(id: string): Promise<Tenant | undefined> {
    const [row] = (await this.pool.query("SELECT id, limits FROM tenants WHERE id = $1", [id])).rows;
    return row && { id: String(row.id), limits: row.limits as Tenant["limits"] };
  }

  async tenantByKey(keyHash: string): Promise<Tenant | undefined> {
    const [row] = (await this.pool.query("SELECT tenants.id, tenants.limits FROM api_keys JOIN tenants ON tenants.id = api_keys.tenant WHERE api_keys.hash = $1", [keyHash])).rows;
    return row && { id: String(row.id), limits: row.limits as Tenant["limits"] };
  }

  async retireTenants(keep: string[]): Promise<number> {
    return this.pool.transaction(async (db) => {
      await db.query(`DELETE FROM api_keys WHERE tenant NOT IN (${IDS})`, [json(keep)]);
      const { rows } = await db.query(
        `WITH done AS (UPDATE tasks SET status = 'cancelled', ended = now(), error = 'its tenant was removed from the config' WHERE status = 'queued' AND tenant NOT IN (${IDS}) RETURNING ${DONE}), ${ledger()} ${NOTIFY_DONE}`,
        [json(keep)],
      );
      return rows.length;
    });
  }

  createTask(tenant: string, spec: TaskSpec): Promise<Task>;
  createTask(tenant: string, spec: TaskSpec, caps: Caps, idem?: Idempotency): Promise<Task | Refusal | Replay>;
  async createTask(tenant: string, spec: TaskSpec, caps?: Caps, idem?: Idempotency): Promise<Task | Refusal | Replay> {
    if (!caps) {
      // No caps, so no clock of theirs: created at the database's.
      const { prompt, ...rest } = spec;
      const { rows } = await this.pool.query(`INSERT INTO tasks (${NEW_TASK}) VALUES ($1, $2, $3, $4, $5, 'queued', now()) RETURNING *`, [newTaskId(this.region), tenant, prompt, json(rest), spec.model ?? null]);
      return toTask(rows[0]);
    }
    // The tenant's lock is held to the transaction's end, so the counts and the insert are one replica's at
    // a time, for this tenant. The statements are sent together and the server commits after the last
    // without waiting for this process, as a claim's are: made a statement at a time (the lock, the key,
    // each count, the insert, the key's, the commit), a create held the lock through each of its replica's
    // turns to read a reply, and every other create of the tenant's, on any replica, waited for those.
    const statements: [string, unknown[]][] = [[`SELECT pg_advisory_xact_lock(${CREATE_LOCK}, hashtext($1))`, [tenant]]];
    if (idem) statements.push([STALE_KEY, [tenant, idem.key, new Date(caps.now.getTime() - IDEMPOTENCY_MS)]]);
    statements.push(admission(tenant, newTaskId(this.region), spec, caps, idem));
    const create = async (): Promise<Task | Refusal | Replay> => {
      const [row] = (await this.pool.together(statements)).at(-1)!.rows;
      if (idem && row.replayed !== null) return { replay: toTask(row), same: row.replayed === idem.hash };
      if (row.id !== null) return toTask(row);
      // No task: the tenant is at a cap, and the row has what was counted of each.
      const refused = refusal(caps, (cap) => Number(row[cap]));
      if (!refused) throw new Error("The database made no task, and counted the tenant at none of its caps");
      return refused;
    };
    // The tenant's turn first: its creates that wait for it take none of the places of all the tenants'.
    // (One of its own at a time where the pool is so small that two would be all the tenants' places.)
    const all = Math.max(1, this.pool.max - 2);
    return this.turn(`tenant ${tenant}`, all > 2 ? 2 : 1, () => this.turn("creates", all, create));
  }

  /**
   * Runs a create in its turn: as one of two of its tenant's in this process (`line` is the tenant's), and
   * then as one of all but two of the pool's connections' worth of creates (the line of them all). The
   * database makes a tenant's creates one at a time anyway, under the tenant's lock, and each that waits
   * for the lock there holds one of the pool's connections meanwhile. When a create was a transaction made
   * a statement at a time, a replica that froze in the middle of one held that lock until it woke, or
   * until the database ended its transaction a minute on (one of a release before this still does), and the
   * tenant's creates that came to another replica meanwhile, its clients' retries among them, soon held
   * every connection of that replica's pool: its renewals of its leases and its runs' events and outcomes
   * waited for one behind them, and past a lease its tasks were ended as a gone replica's, a live one's and
   * every tenant's (bench/service-chaos.ts found it). Now two of a tenant's creates are in the database, one
   * in its transaction and one that waits for the lock, so that the lock is passed on as it was, without a
   * turn of this process between, and the rest wait here, in the order they came; and as a frozen replica
   * may hold several tenants' locks, the creates of all the tenants leave two connections alone, one for
   * the round of renewals and one for the runs' writes (with a pool of four or fewer, where two of a tenant's
   * would be all the creates', one of a tenant's is in the database at a time). A create waits here for as long as a query waits
   * for a connection at most, in each line, past which it fails as that query does. The two connections are
   * the scheduler's during a burst of creates too, which took them all before: fewer are made a second
   * then, and the tasks run meanwhile (docs/server.md, What the service itself takes).
   */
  private async turn<T>(name: string, atOnce: number, create: () => Promise<T>): Promise<T> {
    let line = this.lines.get(name);
    if (!line) this.lines.set(name, (line = { free: atOnce, waiting: [] }));
    const { waiting } = line;
    if (line.free > 0) line.free--;
    else {
      const ms = this.pool.acquireTimeoutMs;
      // Its turn is given to it by a create that ends (below).
      await new Promise<void>((go, fail) => {
        const waiter = { go, timer: undefined as NodeJS.Timeout | undefined };
        // A plain error, as the pool's for a connection that didn't come: a caller may try again.
        if (ms > 0) {
          waiter.timer = setTimeout(() => {
            waiting.splice(waiting.indexOf(waiter), 1);
            fail(new BusyError(`the creates before this one (${name}) weren't over within ${ms} ms`));
          }, ms);
        }
        waiting.push(waiter);
      });
    }
    try {
      return await create();
    } finally {
      const next = waiting.shift();
      clearTimeout(next?.timer);
      if (next) next.go();
      else if (++line.free === atOnce) this.lines.delete(name);
    }
  }

  async task(id: string): Promise<Task | undefined> {
    const [row] = (await this.pool.query("SELECT * FROM tasks WHERE id = $1", [id])).rows;
    return row && toTask(row);
  }

  async standing(tenant: string, now: Date): Promise<Standing> {
    const { day, dayStart, nextDay, monthStart, nextMonth } = periods(now);
    const [row] = (await this.pool.query(STANDING, [tenant, dayStart, nextDay, day, isoDay(monthStart), isoDay(nextMonth)])).rows;
    return { queued: Number(row.queued), running: Number(row.running), tasksToday: Number(row.tasks_today), usdToday: Number(row.usd_today), usdThisMonth: Number(row.usd_this_month) };
  }

  async tasks(tenant: string, { status = [], limit = 100, before, prompts = false }: TasksQuery = {}): Promise<Task[]> {
    const params: unknown[] = [tenant];
    const older = before ? ` AND n < (SELECT n FROM tasks WHERE id = $${params.push(before)} AND tenant = $1)` : "";
    const last = `ORDER BY n DESC LIMIT $${params.push(limit)}`;
    const one = (status: TaskStatus | undefined, columns: string) =>
      `SELECT ${TASK_COLUMNS}, ${longColumns(prompts)}${columns} FROM tasks WHERE tenant = $1${status ? ` AND status = $${params.push(status)}` : ""}${older} ${last}`;
    // Several statuses: each one's newest `limit`, read in its index's order as a single status is, then the
    // newest `limit` of those. status IN (...) would sort every task of the tenant's in them.
    const sql = status.length < 2 ? one(status[0], "") : `${status.map((status) => `(${one(status, ", n")})`).join(" UNION ALL ")} ${last}`;
    return (await this.pool.query(sql, params)).rows.map(toTask);
  }

  async inStatus(status: TaskStatus): Promise<Task[]> {
    return (await this.pool.query("SELECT * FROM tasks WHERE status = $1 ORDER BY n", [status])).rows.map(toTask);
  }

  async queuedTenants(): Promise<string[]> {
    const { rows } = await this.pool.query("SELECT id FROM tenants WHERE EXISTS (SELECT 1 FROM tasks WHERE tasks.tenant = tenants.id AND status = 'queued') ORDER BY id");
    return rows.map((row) => String(row.id));
  }

  async claim(tenant: string, { owner, leaseMs, concurrency, tenantConcurrency }: ClaimTerms): Promise<Task | "full" | "tenant full" | undefined> {
    // The lock is held to the transaction's end: the count and the claim are one replica's at a time. Both
    // statements are sent together, and the server commits after the second without waiting for this
    // process: the lock is every replica's, and a transaction made a statement at a time held it through
    // each of this replica's turns to read a reply, so a busy replica held up the claims of all.
    const [, { rows }] = await this.pool.together([[`SELECT pg_advisory_xact_lock(${CLAIM_LOCK})`], [CLAIM, [tenant, owner, leaseMs, concurrency, tenantConcurrency]]]);
    const [row] = rows;
    if (Number(row.total) >= concurrency) return "full";
    if (Number(row.mine) >= tenantConcurrency) return "tenant full";
    return row.id === null ? undefined : toTask(row);
  }

  async renew(ids: string[], owner: string, leaseMs: number): Promise<{ id: string; cancel: boolean }[]> {
    // The tasks are locked first, in the order of their ids, as the end of lapsed tasks locks them (expire):
    // a replica that was frozen or cut off for a lease renews as it wakes, while another's round ends those
    // very tasks, and an UPDATE alone locks the rows as it comes on them, so each held one the other waited
    // for until Postgres failed one of them ("deadlock detected", after a second). FOR NO KEY UPDATE is the
    // lock the UPDATE takes anyway: an event's write (LIVE, above) still doesn't wait for a renewal.
    const { rows } = await this.pool.query(
      `WITH mine AS (SELECT id FROM tasks WHERE id IN (${IDS}) AND owner = $2 AND status = 'running' ORDER BY id FOR NO KEY UPDATE)
       UPDATE tasks SET lease_until = now() + $3 * interval '1 millisecond' WHERE id IN (SELECT id FROM mine) RETURNING id, cancel_requested`,
      [json(ids), owner, leaseMs],
    );
    return rows.map((row: Row) => ({ id: String(row.id), cancel: row.cancel_requested === true }));
  }

  async expire(error: string, graceMs = 0): Promise<string[]> {
    // The database's clock, not the replicas', says when a lease ran out. The tasks are locked first, FOR
    // UPDATE, which the UPDATE wouldn't take by itself (it changes no key): their replica may not be gone but
    // frozen, or cut off, and back as this is done, and a write of its run's events that is under way is
    // waited for, as one that comes now waits for this and then stores nothing (LIVE, above). So a task that
    // has ended has all the events it will ever have. In the order of their ids, as a batch of events locks
    // its tasks and a renewal its own (renew), so none of them waits for another while it holds what that
    // one needs.
    const { rows } = await this.pool.query(
      `WITH gone AS (SELECT id FROM tasks WHERE status = 'running' AND (lease_until IS NULL OR lease_until < now() - $2 * interval '1 millisecond') ORDER BY id FOR UPDATE),
         done AS (UPDATE tasks SET status = 'error', error = $1, ended = now() WHERE id IN (SELECT id FROM gone) RETURNING ${DONE}), ${ledger()} ${NOTIFY_DONE}`,
      [error, graceMs],
    );
    return rows.map((row) => String(row.id));
  }

  async requestCancel(id: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `WITH asked AS (UPDATE tasks SET cancel_requested = true WHERE id = $1 AND status = 'running' RETURNING id) SELECT pg_notify('${CANCELS}', json_build_object('task', id)::text) FROM asked`,
      [id],
    );
    return rows.length === 1;
  }

  async cancelQueued(id: string): Promise<boolean> {
    const { rows } = await this.pool.query(`WITH done AS (UPDATE tasks SET status = 'cancelled', ended = now() WHERE id = $1 AND status = 'queued' RETURNING ${DONE}), ${ledger()} ${NOTIFY_DONE}`, [id]);
    return rows.length === 1;
  }

  async finish(id: string, owner: string, outcome: Outcome): Promise<boolean> {
    const { input, output, cacheRead, cacheWrite, costUsd } = spentOf(outcome);
    const { rows } = await this.pool.query(
      `WITH done AS (UPDATE tasks SET status = $3, exit_code = $4, stop = $5, error = $6, stats = $7, usage = $8, cost = $9, result = $15, result_truncated = $16::boolean, outputs = $17, ended = now()
       WHERE id = $1 AND status = 'running' AND owner = $2 RETURNING ${DONE}), ${ledger("$10::bigint, $11::bigint, $12::bigint, $13::bigint, $14::double precision")} ${NOTIFY_DONE}`,
      [id, owner, outcome.status, outcome.exitCode, outcome.stop, outcome.error, json(outcome.stats), json(outcome.usage), outcome.cost, input, output, cacheRead, cacheWrite, costUsd, outcome.result ?? null, outcome.resultTruncated ?? false, json(outcome.outputs)],
    );
    return rows.length === 1;
  }

  //
  // Each event was a statement and a commit of its own, on one of the pool's few connections: with many runs
  // writing at once, the events waited for a connection more than for the disk. So the events that wait are
  // written by one statement, one batch at a time, and those that come while it runs make the next: one run
  // alone still has each of its events committed by itself, and many share a commit. Each is stored, for its
  // caller, only once its batch is committed.
  addEvent(task: string, seq: number, event: object): Promise<boolean> {
    return new Promise((stored, failed) => {
      this.pending.push({ task, seq, json: JSON.stringify(event), stored, failed });
      if (this.pending.length === 1 && !this.flushing) setImmediate(() => void this.flush());
    });
  }

  /** Writes the events that wait, EVENT_BATCH at most, then those that came meanwhile. A failure is each one's: each is tried again by its caller. */
  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.pending.length) {
        const batch = this.pending.splice(0, EVENT_BATCH);
        try {
          const live = await this.write(batch);
          for (const { task, stored } of batch) stored(live.has(task));
        } catch (err) {
          if (batch.length === 1) {
            batch[0].failed(err);
            continue;
          }
          // One event the database refuses (a seq no integer holds, say, from a run that writes its own
          // events) must not fail the other runs' with it: each is written alone, and fails alone.
          await Promise.all(batch.map((one) => this.write([one]).then((live) => one.stored(live.has(one.task)), one.failed)));
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /**
   * One statement for a batch of events: the tasks among them that still take events (TAKES, above). Their
   * rows are locked in the order of their ids, so two batches (two replicas') never wait on each other;
   * nothing is stored for a task that has ended, or for one the store doesn't have. Each event kept is
   * announced, all of them counted in one row that the tasks are read beside. Whether a task has ended is
   * read from its row once it is locked, and asked of it after, not where the rows are looked for: with
   * `ended IS NULL` there, on a table the database has counted nothing of yet (a new deployment's, a
   * benchmark's), it expected one row of the scan and compared every task with every event of the batch: 15
   * ms for the tasks of a batch of 40 among 2,000, where this takes 0.5 as the statement before it did.
   */
  private async write(batch: { task: string; seq: number; json: string }[]): Promise<Set<string>> {
    const { rows } = await this.pool.query(
      `WITH input (task, seq, json) AS (VALUES ${batch.map((_, i) => `($${3 * i + 1}::text, $${3 * i + 2}::integer, $${3 * i + 3}::text)`).join(", ")}),
         held AS (SELECT id, ended FROM tasks WHERE id IN (SELECT task FROM input) AND purged IS NULL ORDER BY id FOR KEY SHARE),
         live AS (SELECT id FROM held WHERE ended IS NULL),
         added AS (INSERT INTO events (task, seq, json) SELECT input.task, input.seq, input.json FROM input JOIN live ON live.id = input.task ON CONFLICT DO NOTHING RETURNING task, seq),
         announced AS (SELECT count(pg_notify('${EVENTS}', json_build_object('task', task, 'seq', seq)::text)) AS n FROM added)
       SELECT live.id FROM announced LEFT JOIN live ON true`,
      batch.flatMap(({ task, seq, json }) => [task, seq, json]),
    );
    return new Set(rows.flatMap((row) => (row.id === null ? [] : [String(row.id)])));
  }

  async events(task: string, after = 0, limit?: number, bytes?: number): Promise<{ seq: number; event: object }[]> {
    // LIMIT NULL is none. An event is left out once those before it come to `bytes`; octet_length reads a
    // stored value's size without reading the value.
    const { rows } = await this.pool.query(
      `SELECT seq, json FROM (
         SELECT seq, json, sum(octet_length(json)) OVER (ORDER BY seq) - octet_length(json) AS before
         FROM events WHERE task = $1 AND seq > $2 ORDER BY seq LIMIT $3) page
       WHERE $4::bigint IS NULL OR before < $4 ORDER BY seq`,
      [task, after, limit ?? null, bytes ?? null],
    );
    return rows.map((row) => ({ seq: Number(row.seq), event: JSON.parse(String(row.json)) }));
  }

  async addApproval(task: string, { id, step, tool, description }: ApprovalRequest): Promise<Approval | undefined> {
    const [row] = (
      await this.pool.query(
        `WITH ${LIVE} INSERT INTO approvals (task, id, step, tool, description, requested_at) SELECT id, $2::text, $3::integer, $4::text, $5::text, now() FROM live ON CONFLICT DO NOTHING RETURNING *`,
        [task, id, step, tool, description],
      )
    ).rows;
    return row && toApproval(row);
  }

  async approval(task: string, id: string): Promise<Approval | undefined> {
    const [row] = (await this.pool.query("SELECT * FROM approvals WHERE task = $1 AND id = $2", [task, id])).rows;
    return row && toApproval(row);
  }

  async approvals(task: string): Promise<Approval[]> {
    return (await this.pool.query("SELECT * FROM approvals WHERE task = $1 ORDER BY n", [task])).rows.map(toApproval);
  }

  async decideApproval(task: string, id: string, { decision, always, by }: Answer): Promise<Approval | undefined> {
    // Announced, so a replica whose jig is waiting for it hears it at once.
    const [row] = (
      await this.pool.query(
        `WITH decided AS (UPDATE approvals SET api_decision = $3, api_always = $4, api_at = now(), decision = $3, always = $4, decided_by = $5, decided_at = now()
           WHERE task = $1 AND id = $2 AND decision IS NULL RETURNING *)
         SELECT *, pg_notify('${APPROVALS}', json_build_object('task', task, 'id', id)::text) FROM decided`,
        [task, id, decision, always, by],
      )
    ).rows;
    return row && toApproval(row);
  }

  async recordApproval(task: string, id: string, { decision, always, by }: Answer): Promise<boolean> {
    // As in SQLite's: a timeout is decided now, an answer by the API kept only as the API gave it.
    const { rowCount } =
      by === "timeout"
        ? await this.pool.query("UPDATE approvals SET decision = 'deny', always = false, decided_by = 'timeout', decided_at = now() WHERE task = $1 AND id = $2", [task, id])
        : await this.pool.query(
            "UPDATE approvals SET decision = $3, always = $4, decided_by = 'api', decided_at = api_at WHERE task = $1 AND id = $2 AND api_decision = $3 AND (NOT $4 OR api_always)",
            [task, id, decision, always],
          );
    return rowCount > 0;
  }

  async given(task: string, id: string): Promise<Given | undefined> {
    return toGiven((await this.pool.query("SELECT api_decision, api_always, decided_by FROM approvals WHERE task = $1 AND id = $2", [task, id])).rows[0]);
  }

  async pendingApprovals(tasks: string[]): Promise<Map<string, number>> {
    const { rows } = await this.pool.query(`SELECT task, count(*) AS n FROM approvals WHERE task IN (${IDS}) AND decision IS NULL GROUP BY task`, [json(tasks)]);
    return new Map(rows.map((row) => [String(row.task), Number(row.n)]));
  }

  // No statement here reads into a stored spec with SQL (see MIGRATIONS): what is kept of it is worked out
  // here and written back whole.
  async purge(id: string): Promise<{ task: Task; first: boolean } | undefined> {
    return this.pool.transaction(async (db) => {
      // FOR UPDATE, which the UPDATE below wouldn't take by itself (it changes no key): an event or an
      // approval being stored holds FOR KEY SHARE on the task, and is waited for, then deleted with the rest.
      const [row] = (await db.query("SELECT spec, purged FROM tasks WHERE id = $1 AND ended IS NOT NULL FOR UPDATE", [id])).rows;
      if (!row) {
        // Not ended, or not there.
        const [task] = (await db.query("SELECT * FROM tasks WHERE id = $1", [id])).rows;
        return task && { task: toTask(task), first: false };
      }
      const [task] = (await db.query(`UPDATE tasks SET purged = coalesce(purged, now()), ${BLANK}, spec = $2 WHERE id = $1 RETURNING *`, [id, json(slimSpec(row.spec as Partial<TaskSpec>))])).rows;
      await db.query("DELETE FROM events WHERE task = $1", [id]);
      await db.query("DELETE FROM approvals WHERE task = $1", [id]);
      return { task: toTask(task), first: row.purged === null };
    });
  }

  async purgeEnded(olderThanMs: number, limit: number): Promise<number> {
    return this.pool.transaction(async (db) => {
      const [lock] = (await db.query(`SELECT pg_try_advisory_xact_lock(${RETAIN_LOCK}) AS mine`)).rows;
      if (lock.mine !== true) return 0;
      // The database's clock, not the replicas', says what is old enough. SKIP LOCKED passes over a task a
      // DELETE is purging meanwhile.
      const { rows } = await db.query(
        "SELECT id, spec FROM tasks WHERE purged IS NULL AND ended IS NOT NULL AND ended < now() - $1 * interval '1 millisecond' ORDER BY ended LIMIT $2 FOR UPDATE SKIP LOCKED",
        [olderThanMs, limit],
      );
      if (!rows.length) return 0;
      // Each task's id with what is kept of its spec, which the three statements read their tasks from.
      const slim = json(Object.fromEntries(rows.map((row) => [String(row.id), slimSpec(row.spec as Partial<TaskSpec>)])));
      await db.query(`UPDATE tasks SET purged = now(), ${BLANK}, spec = s.value FROM json_each($1::json) s WHERE tasks.id = s.key`, [slim]);
      await db.query("DELETE FROM events WHERE task IN (SELECT json_object_keys($1::json))", [slim]);
      await db.query("DELETE FROM approvals WHERE task IN (SELECT json_object_keys($1::json))", [slim]);
      return rows.length;
    });
  }

  async forgetKeys(now: Date): Promise<number> {
    return (await this.pool.query("DELETE FROM idempotency WHERE created <= $1", [new Date(now.getTime() - IDEMPOTENCY_MS)])).rowCount ?? 0;
  }

  async usage(query: UsageQuery): Promise<UsageRow[]> {
    const keys = usageKeys(query);
    const params: unknown[] = [query.from, query.to];
    const where = ["day >= $1", "day <= $2", ...(query.tenant !== undefined ? [`tenant = $${params.push(query.tenant)}`] : [])];
    const sql = `SELECT ${[...keys, USAGE_SUMS].join(", ")} FROM usage WHERE ${where.join(" AND ")}${keys.length ? ` GROUP BY ${keys.join(", ")}` : ""}`;
    return usageRows((await this.pool.query(sql, params)).rows, keys);
  }

  async heartbeat(replica: string, ms: number): Promise<void> {
    // The database's clock, as for the leases.
    await this.pool.query("INSERT INTO replicas (id, seen_until) VALUES ($1, now() + $2 * interval '1 millisecond') ON CONFLICT (id) DO UPDATE SET seen_until = excluded.seen_until", [replica, ms]);
    await this.pool.query("DELETE FROM replicas WHERE seen_until < now()");
  }

  async leave(replica: string): Promise<void> {
    await this.pool.query("DELETE FROM replicas WHERE id = $1", [replica]);
  }

  async counts(): Promise<Counts> {
    const tasks = (await this.pool.query(COUNT_TASKS)).rows;
    const [pending] = (await this.pool.query(COUNT_PENDING)).rows;
    const [replicas] = (await this.pool.query("SELECT count(*) AS n FROM replicas WHERE seen_until >= now()")).rows;
    return countsOf(tasks, Number(pending.n), Number(replicas.n));
  }

  async ping(): Promise<void> {
    await this.pool.query("SELECT 1");
  }

  poolStats(): PoolStats {
    return this.pool.stats();
  }

  async close(): Promise<void> {
    // The events that wait are written first, or told that they weren't.
    while (this.pending.length || this.flushing) await (this.flushing ? new Promise((done) => setTimeout(done, 5)) : this.flush());
    await this.pool.close();
  }
}

/** Moves the schema on, under a lock, so replicas starting together run each migration once. */
async function migrate(pool: Pool): Promise<void> {
  await pool.transaction(async (db) => {
    await db.query(`SELECT pg_advisory_xact_lock(${MIGRATE_LOCK})`);
    await db.query("CREATE TABLE IF NOT EXISTS jig_schema (version integer NOT NULL)");
    const [row] = (await db.query("SELECT version FROM jig_schema")).rows;
    const version = row ? Number(row.version) : 0;
    if (!row) await db.query("INSERT INTO jig_schema (version) VALUES (0)");
    if (version > MIGRATIONS.length) throw new Error(`it was made by a newer version of the task service (schema ${version})`);
    // Postgres changes its schema in a transaction like anything else: a migration that fails leaves none of it.
    for (const migration of MIGRATIONS.slice(version)) for (const statement of migration.split(";").filter((part) => part.trim())) await db.query(statement);
    await db.query("UPDATE jig_schema SET version = $1", [MIGRATIONS.length]);
  });
}
