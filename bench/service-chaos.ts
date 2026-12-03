// What replicas of the task service must still keep together while they die: bench/service-replicas.ts's
// harness (each replica a process of its own, this script forked, with a stand-in runner: no jig, no
// container, no model; one Postgres), under a steady load, while in turn one replica is killed (SIGKILL) and
// another started, one is frozen for two leases (SIGSTOP, then SIGCONT: it comes back to tasks the others
// have ended), in the middle of a create if it can be caught there, every connection the replicas hold to
// the database is closed from under them, once and then in a burst, and one is asked to stop (SIGTERM) while
// it runs tasks. From the repository's root:
//   JIG_TEST_POSTGRES_URL=postgres://... node bench/service-chaos.ts
// The URL's user must be a superuser: the replicas log in as a role made for the run, so that their
// connections, and no other session's, can be found in pg_stat_activity and closed (pg_terminate_backend).
// The service's client names every connection "jig" and a session's search_path can't be read from another,
// so neither tells one schema's connections from another's on a server that is shared.
//
// The clients are this process: creates at RATE (36) a second over 8 tenants, the first of which gets a
// quarter of them, each with an Idempotency-Key and tried again with it, on the next replica, after a 5xx,
// a dropped connection or two seconds without an answer; two keys in nine are sent again on purpose once
// they were answered, one with the same body and one with another. One task in three is followed, through
// another replica than the one it was posted to, and a stream that is cut or says nothing for three seconds
// (the replicas send a comment every second) is asked for again from the next replica with Last-Event-ID.
// One task in three is cancelled, half of them as soon as they are made and half of them half a run later.
// LEASE_SECONDS (3), CONCURRENCY (24, the service's cap), TENANT_CONCURRENCY (5), EVENTS (20) and RUN_MS
// (600) change the rest; LOGS=1 prints what each replica logged.
//
// What must hold at the end is checked under "What must hold", below, each with where the manual says so;
// any that doesn't is printed and the exit code is 1.

import { type ChildProcess, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Service, startService } from "../server/api.ts";
import { createLog } from "../server/log.ts";
import { Pool } from "../server/pg.ts";
import type { JigEvent, RunHandle, Runner } from "../server/runner.ts";
import type { Outcome } from "../server/store.ts";
import { dropPostgresDatabases, postgresDatabase } from "../test/postgres.ts";
import { ending, heard, key, mostAtOnce, type Ran, SECRET, step, tenantsOf } from "./service-replicas.ts";

const env = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const TENANTS = 8;
const LEASE_MS = env("LEASE_SECONDS", 3) * 1000;
const CONCURRENCY = env("CONCURRENCY", 24);
const TENANT_CONCURRENCY = env("TENANT_CONCURRENCY", 5);
const EVENTS = env("EVENTS", 20);
const RUN_MS = env("RUN_MS", 600);
const RATE = env("RATE", 36);
/** How long a client waits for an answer before it asks again, and a follower for anything on its stream. */
const ANSWER_MS = 2000;
const STALL_MS = 3000;
/** Which tenant the i-th create is for: the first gets a quarter, more than its cap runs, so it queues. */
const SHARE = [0, 1, 2, 0, 3, 4, 5, 0, 6, 7, 1, 2];

// The scheduler's texts for a task it ended as an error (server/scheduler.ts keeps them to itself).
const SHUTDOWN = "the task service stopped while it ran";
const EXPIRED = `${SHUTDOWN} (the replica running it stopped renewing its lease: it crashed, was killed or lost the database)`;

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

/** What the parent tells a replica to start with. */
interface Start {
  database: string;
  dataDir: string;
  replicaId: string;
}
/** What a replica says once it has stopped, by a stop or a SIGTERM (a killed one says nothing). */
interface Report {
  /** jig_service_store_errors_total, by retried, and jig_service_lease_errors_total, as it began to stop. */
  storeRetried: number;
  storeGivenUp: number;
  leaseErrors: number;
  /** When this replica first asked its store to keep each event of a task (the seq-th at seq - 1), in ms. */
  wrote: Record<string, number[]>;
  /** Each outcome it asked its store to keep: when, and whether the store took it. */
  finished: [task: string, at: number, stored: boolean][];
}
// A run's start and end are told as they happen, so a replica that is killed has told of the runs it began.
type Said = { url: string } | { started: [task: string, tenant: string, at: number] } | { ended: [task: string, at: number] } | { report: Report };

//
// A replica: a process of its own, started by the parent's message; stopped by its next, or by a SIGTERM.
//

/**
 * service-replicas.ts's stand-in, which a cancel stops: EVENTS events over RUN_MS and an end that spent a
 * little, or no end once it is stopped. Its start and its end are told to the parent on the machine's clock
 * (Date.now(), which the database's times are compared with): the start once the claim is back, the end
 * before the outcome is stored, so the task holds its slot in the store from before the one to after the
 * other.
 */
function runner(say: (said: Said) => void): Runner {
  return {
    async start(task, tenant): Promise<RunHandle> {
      say({ started: [task.id, tenant.id, Date.now()] });
      let stopped = false;
      let wake: (() => void) | undefined;
      const pause = (ms: number) =>
        new Promise<void>((done) => {
          const timer = setTimeout(done, ms);
          wake = () => (clearTimeout(timer), done());
        });
      return {
        events: (async function* (): AsyncGenerator<JigEvent> {
          try {
            for (let seq = 1; seq < EVENTS && !stopped; seq++) {
              yield step(seq);
              if (!stopped) await pause(RUN_MS / EVENTS);
            }
            if (!stopped) yield ending(EVENTS);
          } finally {
            // However it ended: read to its end, stopped, or left by a scheduler that couldn't store an event.
            say({ ended: [task.id, Date.now()] });
          }
        })(),
        wait: async () => ({ exitCode: stopped ? null : 0, timedOut: false }),
        cancel: () => {
          stopped = true;
          wake?.();
        },
      };
    },
  };
}

function replica(): void {
  const say = (said: Said) => void process.send!(said);
  let api: Service | undefined;
  let stopping = false;
  const wrote: Report["wrote"] = {};
  const finished: Report["finished"] = [];
  const stop = async () => {
    if (stopping || !api) return;
    stopping = true;
    const metrics = await api.metrics.registry.render().catch(() => "");
    const count = (line: string) => Number(metrics.split("\n").find((one) => one.startsWith(line))?.split(" ").at(-1) ?? NaN);
    const report: Report = { storeRetried: count('jig_service_store_errors_total{retried="true"}'), storeGivenUp: count('jig_service_store_errors_total{retried="false"}'), leaseErrors: count("jig_service_lease_errors_total"), wrote, finished };
    // As server/api.ts's own SIGTERM: the runs are stopped and marked, and the process exits with 0.
    await api.close();
    process.send!({ report } satisfies Said, () => process.exit(0));
  };
  // A parent that was killed leaves no replica polling the database behind it.
  process.on("disconnect", () => process.exit(1));
  process.once("SIGTERM", () => void stop());
  process.on("message", async (message: { start?: Start; stop?: true }) => {
    if (message.start) {
      const { database, dataDir, replicaId } = message.start;
      api = await startService(
        {
          port: 0,
          internal: { port: 0 },
          database,
          dataDir,
          model: "claude-opus-5-5",
          gatewayBaseUrl: "http://127.0.0.1:1/anthropic",
          concurrency: CONCURRENCY,
          leaseSeconds: LEASE_MS / 1000,
          heartbeatSeconds: 1,
          replicaId,
          maxStreams: 100_000,
          tenants: tenantsOf(TENANTS, TENANT_CONCURRENCY),
        },
        { secret: SECRET, runner: runner(say), log: createLog("load", { level: "error", format: "text" }) },
      );
      // What this replica asks its store to keep, and when: the parent sets it against when each task ended.
      const { store } = api;
      const addEvent = store.addEvent.bind(store);
      store.addEvent = (task, seq, event) => {
        (wrote[task] ??= [])[seq - 1] ??= Date.now();
        return addEvent(task, seq, event);
      };
      const finish = store.finish.bind(store);
      store.finish = async (id: string, owner: string, outcome: Outcome) => {
        const at = Date.now();
        const stored = await finish(id, owner, outcome);
        finished.push([id, at, stored]);
        return stored;
      };
      say({ url: api.url });
    } else if (message.stop) await stop();
  });
}

//
// The parent: the clients, what is done to the replicas, and the checks.
//

interface Replica {
  id: string;
  child: ChildProcess;
  url: string;
  /** Whether clients still post to it: until it is killed or told to stop (a frozen one is, as none can tell). */
  up: boolean;
  stderr: string;
  exited: Promise<{ code: number | null; signal: string | null }>;
  report?: Report;
  killed?: number;
  frozen?: [from: number, to: number];
  terminated?: number;
}

/** A task as its clients know it. */
interface Made {
  i: number;
  key: string;
  tenant: number;
  id: string;
  /** The stream's event ids as they came, over every reconnect, and the status its done gave. */
  stream?: number[];
  done?: string;
  /** A cancel's answer, and when it came: 200 cancelled while queued, 202 asked of its run, 409 ended already. */
  cancel?: { status: number; at: number };
  cancelAsked?: true;
}

const headers = (tenant: number) => ({ authorization: `Bearer ${key(tenant)}`, "content-type": "application/json" });

async function chaos(): Promise<boolean> {
  const base = mkdtempSync(join(tmpdir(), "jig-chaos-"));
  const admin = new Pool(process.env.JIG_TEST_POSTGRES_URL!, { max: 2 });
  const schemaUrl = await postgresDatabase();
  const schema = /search_path=(\w+)/.exec(new URL(schemaUrl).searchParams.get("options")!)![1];
  // The replicas' own role: what tells their connections from every other session's on the server.
  const role = `jig_chaos_${randomBytes(6).toString("hex")}`;
  const password = randomBytes(12).toString("hex");
  const db = new Pool(schemaUrl, { max: 4 });
  const replicas: Replica[] = [];
  const problems: string[] = [];
  const problem = (text: string) => void (problems.length < 200 && problems.push(text));
  /** What the runners told: each run's start, by task (more than one is a task started twice), and its end. */
  const starts = new Map<string, { replica: string; tenant: string; at: number }[]>();
  const ends = new Map<string, number>();
  const happened: string[] = [];
  const began = Date.now();
  const note = (what: string) => happened.push(`${((Date.now() - began) / 1000).toFixed(1)} s: ${what}`);

  const spawn = async (): Promise<Replica> => {
    const id = `replica-${replicas.length}`;
    const child = fork(fileURLToPath(import.meta.url), ["replica"], { silent: true });
    const replica: Replica = { id, child, url: "", up: false, stderr: "", exited: new Promise((done) => child.once("exit", (code, signal) => done({ code, signal }))) };
    replicas.push(replica);
    child.stderr!.on("data", (chunk: Buffer) => (replica.stderr += chunk.toString()));
    child.stdout!.resume();
    child.on("message", (said: Said) => {
      if ("started" in said) starts.set(said.started[0], [...(starts.get(said.started[0]) ?? []), { replica: id, tenant: said.started[1], at: said.started[2] }]);
      else if ("ended" in said) ends.set(said.ended[0], said.ended[1]);
      else if ("report" in said) replica.report = said.report;
    });
    const database = new URL(schemaUrl);
    database.username = role;
    database.password = password;
    child.send({ start: { database: database.toString(), dataDir: join(base, id), replicaId: id } satisfies Start });
    replica.url = (await heard<{ url: string }>(child)).url;
    replica.up = true;
    return replica;
  };
  /** The runs a replica has going, as the parent has heard. */
  const running = (id: string) => [...starts].filter(([task, runs]) => runs.some((run) => run.replica === id) && !ends.has(task)).length;
  /** Closes every connection the replicas hold, the pools' and the listeners': only their role's sessions. */
  const cuts: number[] = [];
  const cut = async () => {
    const { rows } = await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()", [role]);
    cuts.push(Date.now());
    return rows.length;
  };

  try {
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
    await admin.query(`GRANT ALL ON SCHEMA ${schema} TO ${role}`);
    // One at a time: the first moves the schema on.
    for (let n = 0; n < 3; n++) await spawn();

    //
    // The clients.
    //
    const made = new Map<string, Made>();
    const byKey = new Map<string, string>();
    const counts = { created: 0, replayed: 0, retried: 0, refused: 0, cancels: 0, reconnects: 0 };
    let creating = true;
    /** Past it, a client gives up: set once the creates stop. */
    let deadline = Infinity;
    const live = () => replicas.filter((replica) => replica.up);
    const pick = (n: number) => live()[n % live().length];

    /** One request, answered within ANSWER_MS or not at all. */
    const ask = async (replica: Replica, path: string, init: RequestInit): Promise<{ status: number; body: { id?: string; status?: string; error?: string }; replay: boolean } | undefined> => {
      try {
        const res = await fetch(`${replica.url}${path}`, { ...init, signal: AbortSignal.timeout(ANSWER_MS) });
        return { status: res.status, body: (await res.json()) as { id?: string }, replay: res.headers.get("idempotent-replay") === "true" };
      } catch {
        return undefined;
      }
    };
    /** A create as a careful client makes it: with its key, again on the next replica until it is answered. */
    const post = async (i: number, idempotencyKey: string, body: string, tenant: number): Promise<{ status: number; id?: string } | undefined> => {
      for (let attempt = 0; Date.now() < deadline; attempt++) {
        const answer = await ask(pick(i + attempt), "/v1/tasks", { method: "POST", headers: { ...headers(tenant), "idempotency-key": idempotencyKey }, body });
        if (answer && answer.status < 500) return { status: answer.status, id: answer.body.id };
        counts.retried++;
        await sleep(100);
      }
      problem(`the create with key ${idempotencyKey} was never answered`);
      return undefined;
    };
    const cancel = async (task: Made, after: number) => {
      await sleep(after);
      task.cancelAsked = true;
      counts.cancels++;
      for (let attempt = 0; Date.now() < deadline; attempt++) {
        const answer = await ask(pick(task.i + 2 + attempt), `/v1/tasks/${task.id}/cancel`, { method: "POST", headers: headers(task.tenant) });
        if (answer && [200, 202, 409].includes(answer.status)) return void (task.cancel = { status: answer.status, at: Date.now() });
        if (answer && answer.status < 500) return problem(`the cancel of ${task.id} was answered ${answer.status} ${answer.body.error}`);
        await sleep(100);
      }
    };
    /** Follows a task's stream to its done, asking the next replica for what comes after the last id it has. */
    const follow = async (task: Made) => {
      const seqs = (task.stream = [] as number[]);
      for (let attempt = 0; Date.now() < deadline; attempt++) {
        const abort = new AbortController();
        const stalled = setTimeout(() => abort.abort(), STALL_MS);
        try {
          const res = await fetch(`${pick(task.i + 1 + attempt).url}/v1/tasks/${task.id}/events`, { headers: { ...headers(task.tenant), ...(seqs.length && { "last-event-id": String(seqs.at(-1)) }) }, signal: abort.signal });
          if (res.status !== 200) throw new Error(`${res.status}`);
          const decoder = new TextDecoder();
          let text = "";
          for await (const chunk of res.body!) {
            stalled.refresh();
            text += decoder.decode(chunk as Uint8Array, { stream: true });
            // Whole frames only: one the cut left half of is asked for again.
            for (let end; (end = text.indexOf("\n\n")) >= 0; text = text.slice(end + 2)) {
              const frame = text.slice(0, end);
              if (/^event: done/m.test(frame)) {
                // The service ends the stream after it; leaving the loop lets go of the response.
                task.done = (JSON.parse(/^data: (.*)$/m.exec(frame)![1]) as { status: string }).status;
                return;
              }
              const id = /^id: ?(\d+)/m.exec(frame);
              if (id) seqs.push(Number(id[1]));
            }
          }
        } catch {
          // Cut, refused or stalled: the next replica is asked.
        } finally {
          clearTimeout(stalled);
        }
        counts.reconnects++;
        await sleep(100);
      }
    };
    const clients: Promise<unknown>[] = [];
    const client = async (i: number) => {
      const tenant = SHARE[i % SHARE.length];
      const idempotencyKey = `chaos-${i}`;
      const body = JSON.stringify({ prompt: `task ${idempotencyKey}`, maxSteps: 5 });
      const answer = await post(i, idempotencyKey, body, tenant);
      if (!answer) return;
      // 200 is this create's own retry, replayed: its first try made the task and its answer was lost.
      if ((answer.status !== 201 && answer.status !== 200) || !answer.id) return void (counts.refused++, problem(`the create with key ${idempotencyKey} was answered ${answer.status}`));
      if (answer.status === 201) counts.created++;
      else counts.replayed++;
      if (byKey.has(idempotencyKey)) return problem(`the key ${idempotencyKey} was answered twice`);
      byKey.set(idempotencyKey, answer.id);
      const task: Made = { i, key: idempotencyKey, tenant, id: answer.id };
      made.set(task.id, task);
      if (i % 3 === 0) clients.push(follow(task));
      if (i % 6 === 1) clients.push(cancel(task, 0));
      if (i % 6 === 4) clients.push(cancel(task, RUN_MS / 2));
      // The key again, on purpose: the same bytes are the same task, other bytes a 422 that names it.
      if (i % 9 === 4 || i % 9 === 7) {
        const same = i % 9 === 4;
        const again = await post(i + 1, idempotencyKey, same ? body : JSON.stringify({ prompt: `another task with ${idempotencyKey}`, maxSteps: 5 }), tenant);
        if (again && (again.status !== (same ? 200 : 422) || again.id !== task.id)) problem(`the key ${idempotencyKey} of ${task.id}, sent again with ${same ? "the same" : "another"} body, was answered ${again.status} ${again.id}`);
      }
    };
    const creates = (async () => {
      for (let i = 0; creating; i++) {
        clients.push(client(i));
        // Paced by the clock, not by the answers: a replica that is slow, or frozen, holds back no create.
        await sleep(Math.max(0, began + ((i + 1) * 1000) / RATE - Date.now()));
      }
    })();

    //
    // What is done to the replicas meanwhile, in turn.
    //
    const [first, second, third] = replicas;
    await sleep(5000);
    first.up = false;
    first.killed = Date.now();
    first.child.kill("SIGKILL");
    note(`SIGKILL to ${first.id}, which had ${running(first.id)} runs going; another is started`);
    await spawn();

    await sleep(6000);
    // Frozen in the middle of a create if it can be, where it holds a tenant's lock on its new tasks, which
    // the tenant's creates through the other replicas then wait for: stopped, and let go again 200 ms later
    // unless a session of the replicas' sits in a transaction with such a lock, 40 times at most (12 s).
    // (Advisory locks of two keys have the first as their classid: 7366 is server/store-pg.ts's CREATE_LOCK.)
    const locks = async () => Number((await admin.query("SELECT count(*) AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE l.locktype = 'advisory' AND l.classid = 7366 AND l.granted AND a.usename = $1 AND a.state = 'idle in transaction' AND a.state_change < now() - interval '100 milliseconds'", [role])).rows[0].n);
    let from = 0;
    let held = 0;
    for (let tries = 0; tries < 40 && !held; tries++) {
      if (tries) {
        second.child.kill("SIGCONT");
        await sleep(100);
      }
      second.child.kill("SIGSTOP");
      from = Date.now();
      await sleep(200);
      held = await locks();
    }
    note(`SIGSTOP to ${second.id}, which had ${running(second.id)} runs going and held ${held} tenant${held === 1 ? "'s" : "s'"} lock on new tasks, for two leases`);
    await sleep(2 * LEASE_MS);
    second.frozen = [from, Date.now()];
    second.child.kill("SIGCONT");
    note(`SIGCONT to ${second.id}`);

    await sleep(6000);
    note(`the replicas' ${await cut()} connections to the database closed`);
    await sleep(5000);
    const closed: number[] = [];
    for (let n = 0; n < 5; n++) {
      closed.push(await cut());
      await sleep(150);
    }
    note(`and five times more, 150 ms apart (${closed.join(", ")} connections)`);

    await sleep(5000);
    third.up = false;
    third.terminated = Date.now();
    third.child.kill("SIGTERM");
    note(`SIGTERM to ${third.id}, which had ${running(third.id)} runs going; another is started once it has exited`);
    await third.exited;
    await spawn();

    await sleep(4000);
    creating = false;
    await creates;
    const createdFor = (Date.now() - began) / 1000;
    deadline = Date.now() + 60_000;
    // Nothing left queued or running: within a minute, or it never will be.
    let open = 0;
    for (;;) {
      await Promise.all(clients.splice(0));
      open = Number((await db.query("SELECT count(*) AS n FROM tasks WHERE status IN ('queued', 'running')")).rows[0].n);
      if ((!open && !clients.length) || Date.now() > deadline) break;
      await sleep(50);
    }
    const seconds = (Date.now() - began) / 1000;

    // Read through the replicas before they stop: what each tenant is told it used.
    const day = (at: number) => new Date(at).toISOString().slice(0, 10);
    const told: { usage?: { tasks: number; input: number; costUsd: number }; used?: { queued: number; running: number; tasksToday: number; usdToday: number } }[] = [];
    for (let tenant = 0; tenant < TENANTS; tenant++) {
      const usage = (await (await fetch(`${pick(tenant).url}/v1/usage?from=${day(began)}&to=${day(Date.now())}`, { headers: headers(tenant) })).json()) as { total?: { tasks: number; input: number; costUsd: number } };
      const limits = (await (await fetch(`${pick(tenant + 1).url}/v1/limits`, { headers: headers(tenant) })).json()) as { used?: { queued: number; running: number; tasksToday: number; usdToday: number } };
      told.push({ usage: usage.total, used: limits.used });
    }
    const oneDay = day(began) === day(Date.now());

    for (const replica of live()) replica.child.send({ stop: true });
    const exits = await Promise.all(replicas.map((replica) => replica.exited));

    //
    // What must hold.
    //
    interface Row {
      id: string;
      tenant: string;
      prompt: string;
      status: string;
      error: string | null;
      owner: string | null;
      cost: number | null;
      /** What its run's end said it spent, of input tokens. */
      input: number | null;
      created: number;
      started: number | null;
      ended: number | null;
    }
    const ms = (column: string) => `(extract(epoch FROM ${column}) * 1000)::float8 AS ${column}`;
    const rows = (await db.query(`SELECT id, tenant, prompt, status, error, owner, cost, (usage->>'input')::float8 AS input, ${ms("created")}, ${ms("started")}, ${ms("ended")} FROM tasks ORDER BY n`)).rows as unknown as Row[];
    const tasks = new Map(rows.map((row) => [row.id, row]));
    const stored = new Map<string, number[]>();
    for (const { task, seq } of (await db.query("SELECT task, seq FROM events ORDER BY task, seq")).rows) stored.set(String(task), [...(stored.get(String(task)) ?? []), Number(seq)]);
    const ledger = new Map<string, { n: number; status: string; input: number; output: number; cost: number }>();
    for (const row of (await db.query("SELECT task, status, input, output, cost_usd FROM usage")).rows) {
      ledger.set(String(row.task), { n: (ledger.get(String(row.task))?.n ?? 0) + 1, status: String(row.status), input: Number(row.input), output: Number(row.output), cost: Number(row.cost_usd) });
    }
    const by = (id: string) => replicas.find((replica) => replica.id === id);
    /** A task's times for a problem's text, in seconds from the start: when the store says it started and ended, and its runner. */
    const at = (time: number | null | undefined) => (time == null ? "never" : `${((time - began) / 1000).toFixed(2)} s`);
    const when = (row: Row) => `started at ${at(row.started)}, its runner from ${at(starts.get(row.id)?.[0].at)} to ${at(ends.get(row.id))}, ended at ${at(row.ended)}`;
    const cutBetween = (from: number, to: number) => cuts.some((at) => at >= from && at <= to);

    // 1. Every task the API answered 201 for exists (and every one a replay named), and an Idempotency-Key
    // made one task at most, whatever was tried again: "the same body again answers 200 with that task's id
    // ... Nothing is made or started" (The API). The tasks are told apart by their prompts, which hold the key.
    for (const task of made.values()) if (!tasks.has(task.id)) problem(`${task.id}, which a create was answered with, isn't in the store`);
    const prompts = new Map<string, number>();
    for (const row of rows) prompts.set(row.prompt, (prompts.get(row.prompt) ?? 0) + 1);
    for (const [prompt, n] of prompts) if (n > 1) problem(`${n} tasks were made for "${prompt}", one Idempotency-Key`);
    for (const row of rows) {
      if (!made.has(row.id)) problem(`${row.id} ("${row.prompt}") is in the store, but no create was answered with it`);
      if (!/^task chaos-\d+$/.test(row.prompt)) problem(`${row.id} was made for "${row.prompt}", the body a key was sent again with`);
    }

    // 2. Every task reached an end, and nothing is left queued or running. A task ends succeeded, cancelled
    // if a cancel was asked for, or as an error with the scheduler's own words: that its replica stopped
    // renewing its lease, for the tasks of the replica that was killed or frozen ("A task whose lease ran
    // out has lost its replica ... and is marked error by whichever replica sees it first", Scheduling), or
    // around a cut of the connections (a claim whose reply was lost is "running for a replica that is gone",
    // Several replicas; an outcome that couldn't be stored "is left to its lease"); that the service stopped
    // while it ran, for the tasks of the replica that was sent SIGTERM; or with the store's error for a run
    // whose write still failed after half a lease, which only a cut explains.
    const errors = { killed: 0, frozen: 0, cut: 0, shutdown: 0, store: 0 };
    const lost = new Set<string>();
    if (open) problem(`${open} task(s) were still queued or running a minute after the last create`);
    for (const row of rows) {
      const owner = row.owner === null ? undefined : by(row.owner);
      if (row.status === "succeeded") continue;
      if (row.status === "cancelled") {
        if (!made.get(row.id)?.cancelAsked) problem(`${row.id} ended cancelled, and no cancel was asked for`);
      } else if (row.status !== "error" || row.started === null || row.ended === null) {
        problem(`${row.id} is ${row.status}${row.error ? `: ${row.error}` : ""}`);
      } else if (row.error === EXPIRED) {
        lost.add(row.id);
        // Whenever the store says it started: a claim the killed replica had sent is carried out though it
        // died meanwhile, a moment after the kill by the database's clock ("that task is running for a
        // replica that is gone", Several replicas), and nothing of that replica's is renewed again.
        if (owner?.killed) errors.killed++;
        else if (owner?.frozen && row.started <= owner.frozen[1] && row.ended >= owner.frozen[0]) errors.frozen++;
        else if (cutBetween(row.started - 200, row.ended)) errors.cut++;
        else problem(`${row.id} of ${row.owner}, which wasn't killed or frozen while it ran, ended as a task whose replica is gone (${when(row)}; no cut of the connections between its start and its end)`);
      } else if (row.error === SHUTDOWN) {
        if (owner?.terminated && row.ended >= owner.terminated) errors.shutdown++;
        else problem(`${row.id} of ${row.owner} ended as stopped with the service, which that replica wasn't then (${when(row)})`);
      } else if (cutBetween(row.started, row.ended)) errors.store++;
      else problem(`${row.id} of ${row.owner} ended as an error no kill, freeze or cut explains (${when(row)}): ${row.error}`);
    }

    // 3. No task was started twice: "A task is claimed in the store ... before it starts, so it never runs
    // twice", and one whose lease ran out "isn't run again" (Scheduling). So the first to run a task is the
    // only one, and what is left to check of a replica that lost its lease is that it stored nothing after:
    // no outcome (the store takes one only from the replica that holds the task, while it runs), and no
    // event, once another replica had ended the task. Each replica's own record of when it first asked its
    // store to keep an event is set against when the store says the task ended; 100 ms are allowed, as an
    // end's time is when its statement began.
    const late = { refused: 0, stored: 0, outcomes: 0 };
    for (const [id, runs] of starts) {
      if (runs.length > 1) problem(`${id} was started ${runs.length} times, by ${runs.map((run) => run.replica).join(" and ")}`);
      if (tasks.get(id) && tasks.get(id)!.owner !== runs[0].replica) problem(`${id} was run by ${runs[0].replica}, and the store says ${tasks.get(id)!.owner} holds it`);
    }
    for (const replica of replicas) {
      for (const [id, times] of Object.entries(replica.report?.wrote ?? {})) {
        const row = tasks.get(id);
        if (!row || row.ended === null) continue;
        const after = times.flatMap((at, index) => (at > row.ended! + 100 ? [index + 1] : []));
        const kept = after.filter((seq) => stored.get(id)?.includes(seq));
        late.refused += after.length - kept.length;
        late.stored += kept.length;
        if (kept.length) problem(`${replica.id} stored ${kept.length} event(s) of ${id} (seq ${kept.join(", ")}) after the task had ended as ${row.status}${row.error === EXPIRED ? ", its lease run out" : ""}: up to ${Math.round(Math.max(...kept.map((seq) => times[seq - 1])) - row.ended)} ms after`);
      }
      for (const [id, at, taken] of replica.report?.finished ?? []) {
        const row = tasks.get(id);
        if (!row || !lost.has(id)) continue;
        late.outcomes++;
        if (taken) problem(`${replica.id}'s outcome for ${id} was stored ${Math.round(at - row.ended!)} ms after the task ended as one whose replica is gone`);
      }
    }
    for (const id of lost) if (ledger.get(id) && (ledger.get(id)!.input || ledger.get(id)!.cost)) problem(`${id}, ended as a task whose replica is gone, has a run's spending in the usage ledger`);

    // 4. A task's events are those its run wrote, each once (the store's key is the task and the seq), with
    // none missing before the last: all EVENTS of a task that succeeded, none of one cancelled while queued.
    for (const row of rows) {
      const seqs = stored.get(row.id) ?? [];
      if (seqs.some((seq, at) => seq !== at + 1)) problem(`${row.id} (${row.status}) has the events ${seqs.join(",")}: one is missing`);
      else if (row.status === "succeeded" && seqs.length !== EVENTS) problem(`${row.id} succeeded with ${seqs.length} events of ${EVENTS}`);
      else if (row.started === null && seqs.length) problem(`${row.id} never started and has ${seqs.length} events`);
    }

    // 5. A followed stream, over all its reconnects, had each stored event once, in order, then done with the
    // status the task ended with: "those so far, the rest as they come, then event: done ... Last-Event-ID
    // resumes after that seq" (The API).
    let followed = 0;
    let streamed = 0;
    for (const task of made.values()) {
      if (!task.stream || !tasks.has(task.id)) continue;
      followed++;
      streamed += task.stream.length;
      const row = tasks.get(task.id)!;
      const seqs = stored.get(task.id) ?? [];
      if (task.done === undefined) problem(`the stream of ${task.id} (${row.status}) never came to its done`);
      else if (task.done !== row.status) problem(`the stream of ${task.id} ended with done ${task.done}, and the task is ${row.status}`);
      else if (task.stream.join() !== seqs.join()) problem(`the stream of ${task.id} (${row.status}${row.error === EXPIRED ? ", its lease run out" : ""}) gave the events ${task.stream.join(",") || "none"} then done, and the store has ${seqs.join(",") || "none"}`);
    }

    // 6. The usage ledger has one row for each ended task, with its status and what its run spent, and what
    // each tenant is told (GET /v1/usage, GET /v1/limits) is what a count of its tasks comes to. A run that
    // came to its end spent what its end says, whatever its task ended as: one cancelled, or stopped with its
    // replica, between its run's last event and its outcome keeps the outcome's status and the run's cost
    // ("an ended run's outcome ... holds what the run spent", server/scheduler.ts).
    for (const row of rows) {
      const entry = ledger.get(row.id);
      if (row.ended === null) continue;
      if (!entry || entry.n !== 1) problem(`${row.id} (${row.status}) has ${entry?.n ?? 0} rows in the usage ledger`);
      else if (entry.status !== row.status) problem(`${row.id} is ${row.status}, and ${entry.status} in the usage ledger`);
      else if (row.status === "succeeded" && (entry.input !== 100 || entry.output !== 50 || entry.cost !== 0.0001)) problem(`${row.id} succeeded, and the usage ledger has ${entry.input} in, ${entry.output} out, $${entry.cost} for it`);
      else if (Math.abs(entry.cost - (row.cost ?? 0)) > 1e-12 || entry.input !== (row.input ?? 0)) problem(`${row.id} (${row.status}) spent ${row.input} tokens in and $${row.cost}, and ${entry.input} and $${entry.cost} in the usage ledger`);
    }
    for (const id of ledger.keys()) if (!tasks.has(id)) problem(`the usage ledger has a row for ${id}, which is no task`);
    for (let tenant = 0; tenant < TENANTS; tenant++) {
      const mine = rows.filter((row) => row.tenant === `load-${tenant}`);
      const ended = mine.filter((row) => row.ended !== null);
      const input = mine.reduce((sum, row) => sum + (row.input ?? 0), 0);
      const cost = mine.reduce((sum, row) => sum + (row.cost ?? 0), 0);
      const { usage, used } = told[tenant];
      if (!usage || usage.tasks !== ended.length || usage.input !== input || Math.abs(usage.costUsd - cost) > 1e-6) problem(`load-${tenant}'s usage says ${usage?.tasks} tasks, ${usage?.input} tokens in, $${usage?.costUsd}; its ${ended.length} ended tasks come to ${input} and $${cost}`);
      if (!used || used.queued !== mine.length - ended.length || used.running !== 0) problem(`load-${tenant}'s limits say ${used?.queued} queued and ${used?.running} running, with ${mine.length - ended.length} of its tasks not ended`);
      else if (oneDay && (used.tasksToday !== mine.length || Math.abs(used.usdToday - cost) > 1e-6)) problem(`load-${tenant}'s limits say ${used.tasksToday} tasks and $${used.usdToday} today; it made ${mine.length}, which cost $${cost}`);
    }

    // 7. A cancel answered 200 was of a queued task: it is cancelled and never ran. One answered 202 was asked
    // of its run: the task is cancelled, unless its replica was lost meanwhile (an error, as above) or the run
    // came to its own end first, which it may within a round of renewals of the answer (the replica that runs
    // it hears of the cancel at once, "or finds the mark when it renews its leases", Several replicas).
    for (const task of made.values()) {
      const row = tasks.get(task.id);
      if (!row || !task.cancel) continue;
      if (task.cancel.status === 200 && (row.status !== "cancelled" || starts.has(task.id))) problem(`${task.id}'s cancel was answered 200, and it ${row.status !== "cancelled" ? `is ${row.status}` : "was run"}`);
      if (task.cancel.status === 202 && row.status === "succeeded" && (ends.get(task.id) ?? row.ended!) > task.cancel.at + LEASE_MS / 3 + 1000) problem(`${task.id}'s cancel was answered 202, and its run went on to succeed ${Math.round((ends.get(task.id) ?? row.ended!) - task.cancel.at)} ms later`);
    }

    // 8. The caps. What the manual promises is a count in the store: "the running tasks are counted there, so
    // replicas sharing the store keep to the caps together" (Scheduling), and a task whose lease ran out is
    // ended there, its slot another's, while "a replica that crashes leaves its runs going until another ends
    // its tasks" and one that "finds it no longer holds a task it runs ... stops the run", at its next round
    // of renewals. So a run counts from its runner's start to its runner's end, as the replicas' runners saw
    // them, or to when the store ended its task for it if that came first (a killed replica's runs told no
    // end): never more than CONCURRENCY of those at once, nor TENANT_CONCURRENCY of a tenant's. Beside that,
    // the runs as they were, the frozen replica's too, are counted and printed, and each run that outlived its
    // lease must have been stopped within a lease (a round and its renewal take a third; the rest is for a
    // busy machine) of its replica waking.
    const ran: Ran[] = [];
    const asWas: Ran[] = [];
    let outlived = 0;
    for (const [id, [run]] of starts) {
      const row = tasks.get(id);
      const end = ends.get(id);
      const taken = row && lost.has(id) ? row.ended! : undefined;
      // Neither: a killed replica's run that had ended, the word of its end lost with it. Counted as a moment.
      const until = Math.min(end ?? Infinity, taken ?? Infinity);
      ran.push([id, run.tenant, run.at, until === Infinity ? run.at : Math.max(run.at, until)]);
      if (end !== undefined) asWas.push([id, run.tenant, run.at, end]);
      const frozen = by(run.replica)?.frozen;
      if (frozen && taken !== undefined && end !== undefined && end > taken) {
        outlived = Math.max(outlived, end - frozen[1]);
        if (end > frozen[1] + LEASE_MS + 1000) problem(`${run.replica}'s run of ${id} went on for ${Math.round(end - frozen[1])} ms after it woke, its lease long run out`);
      }
    }
    const most = mostAtOnce(ran);
    const perTenant = (runs: Ran[]) => Math.max(0, ...Array.from({ length: TENANTS }, (_, n) => mostAtOnce(runs.filter(([, tenant]) => tenant === `load-${n}`))));
    const mostOfTenant = perTenant(ran);
    if (most > CONCURRENCY) problem(`${most} ran at once, past the service's cap of ${CONCURRENCY}`);
    if (mostOfTenant > TENANT_CONCURRENCY) problem(`${mostOfTenant} of one tenant's ran at once, past its cap of ${TENANT_CONCURRENCY}`);

    // 9. No replica ended but as it was told to: the killed one by its signal, the others with 0, and none
    // wrote anything but its log's lines (an exception that nothing caught would be there).
    for (const [n, replica] of replicas.entries()) {
      const { code, signal } = exits[n];
      if (replica.killed ? signal !== "SIGKILL" : code !== 0) problem(`${replica.id} exited with ${code ?? signal}${replica.killed ? ", not by its SIGKILL" : ""}`);
      if (!replica.killed && !replica.report) problem(`${replica.id} stopped without its report`);
      const stray = replica.stderr.split("\n").filter((line) => line && !line.startsWith("jig load: "));
      if (stray.length) problem(`${replica.id} wrote to stderr, beside its log: ${stray.slice(0, 5).join(" | ")}`);
    }

    console.log(`  ${rows.length} tasks made in ${createdFor.toFixed(0)} s (${counts.created} answered 201, ${counts.replayed} by the replay of a retry; ${counts.retried} tries unanswered or 5xx and made again), all ended after ${seconds.toFixed(0)} s`);
    for (const line of happened) console.log(`    ${line}`);
    const status = (name: string) => rows.filter((row) => row.status === name).length;
    const answered = (code: number) => [...made.values()].filter((task) => task.cancel?.status === code).length;
    console.log(`  ended: ${status("succeeded")} succeeded, ${status("cancelled")} cancelled (of ${counts.cancels} cancels, ${answered(200)} answered 200, ${answered(202)} 202 and ${answered(409)} 409), ${status("error")} errors: ${errors.killed} the killed replica's, ${errors.frozen} the frozen one's, ${errors.shutdown} stopped with the SIGTERM, ${errors.cut} left to their lease around a cut, ${errors.store} whose writes failed for half a lease`);
    console.log(`  the frozen replica, awake again: ${late.refused + late.stored} event(s) and ${late.outcomes} outcome(s) of tasks ended meanwhile sent to the store, ${late.stored} of the events and none of the outcomes stored; its runs were stopped within ${Math.round(outlived)} ms`);
    console.log(`  most at once: ${most} of ${CONCURRENCY}, of one tenant ${mostOfTenant} of ${TENANT_CONCURRENCY} (with the runs that outlived their lease counted to their own end: ${mostAtOnce(asWas)} and ${perTenant(asWas)})`);
    console.log(`  ${followed} streams followed to their done, ${streamed} events, over ${counts.reconnects} reconnects`);
    for (const replica of replicas) {
      const lines = replica.stderr.split("\n").filter(Boolean).length;
      const report = replica.report;
      console.log(`  ${replica.id}: ${report ? `store errors ${report.storeRetried} retried, ${report.storeGivenUp} given up on; ${report.leaseErrors} rounds of renewals failed` : "killed, its counts with it"}; ${lines} log lines at error`);
    }
    console.log(problems.length ? `  ${problems.length} PROBLEM(S):` : "  every check held");
    for (const text of problems.slice(0, 40)) console.log(`    ${text}`);
    if (process.env.LOGS) for (const replica of replicas) console.log(`--- ${replica.id}\n${replica.stderr}`);
    return problems.length === 0;
  } finally {
    for (const replica of replicas) if (replica.child.exitCode === null && replica.child.signalCode === null) replica.child.kill("SIGKILL");
    await db.close();
    // The schema first, with the tables the role made in it: a role that owns anything can't be dropped.
    await admin.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1", [role]).catch(() => {});
    await dropPostgresDatabases();
    await admin.query(`DROP ROLE IF EXISTS ${role}`).catch((err: unknown) => console.error(`couldn't drop the role ${role}: ${err instanceof Error ? err.message : String(err)}`));
    await admin.close();
    rmSync(base, { recursive: true, force: true });
  }
}

if (process.argv[2] === "replica") replica();
else {
  if (!process.env.JIG_TEST_POSTGRES_URL) throw new Error("JIG_TEST_POSTGRES_URL isn't set: replicas share a Postgres database");
  console.log(`node ${process.version}, ${cpus().length} cores; 3 replicas, ${TENANTS} tenants, RATE=${RATE} LEASE_SECONDS=${LEASE_MS / 1000} CONCURRENCY=${CONCURRENCY} TENANT_CONCURRENCY=${TENANT_CONCURRENCY} EVENTS=${EVENTS} RUN_MS=${RUN_MS}`);
  process.exit((await chaos()) ? 0 : 1);
}
