// How much the model gateway itself takes: many model calls at once through server/gateway.ts, the provider a
// stand-in that streams a reply as the Messages API does (no model, no key that works anywhere). What a real
// call costs is the model's; this is what the gateway adds to it, and how many calls a second one gateway
// passes before it is the gateway that holds them back. Each gateway is a process of its own, started as a
// deployment starts it (node server/gateway.ts --config ...), the stand-in provider another, the clients this
// one. From the repository's root:
//   node bench/gateway-load.ts                                    the state in memory
//   JIG_TEST_REDIS_URL=redis://... node bench/gateway-load.ts     in Redis too, with one gateway and with two
// REQUESTS (2000), CLIENTS (32), TASKS (40), TENANTS (4), CHUNKS (100), STREAM_MS (250) and BODY_KB (32)
// change the load; TENANT_CONCURRENT and CONCURRENT the caps (by default three quarters over a tenant's even share
// of the clients, and the clients' number); WARM (twice the clients) is how many calls go first, unmeasured,
// so a gateway just started isn't what is timed. GATEWAY_PROF=<dir> writes each gateway's CPU profile there,
// and SCENARIOS=memory,redis1 runs only those (direct, memory, redis1, redis2).
//   CHAOS=1 node bench/gateway-load.ts                            two gateways and a Redis of its own, failing in turn
// (see chaos, below: it needs redis-server on the PATH, or REDIS_SERVER, and no JIG_TEST_REDIS_URL.)
//
// It checks what it measures: every request's body reached the provider byte for byte and with the pool's
// key, every reply came back whole and byte for byte, what the gateway counted for each task and tenant is
// what the provider sent, the provider never held more calls at once than the caps allow, and nothing is left
// in flight after. The measured calls alone would not show a cap that is not kept (the clients are no more
// than the cap for all, and a tenant's share of them seldom over its own), so after them, unmeasured, come
// bursts of twice each cap, of each tenant alone and then of all: the provider must have held exactly the
// cap of each, no more (the cap is kept) and no less (no slot of an earlier call was left taken). Any of
// these failing ends it with status 1.

import { type ChildProcess, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { Agent, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Usage } from "../src/agent.ts";
import { costOf } from "../src/prices.ts";
import type { GatewayConfig } from "../server/gateway.ts";
import { Redis } from "../server/redis.ts";
import { mintToken } from "../server/token.ts";

const env = (name: string, fallback: number) => Number(process.env[name] ?? fallback);
const REQUESTS = env("REQUESTS", 2000);
const CLIENTS = env("CLIENTS", 32);
const TASKS = env("TASKS", 40);
const TENANTS = Math.min(env("TENANTS", 4), TASKS); // task n is tenant n's, so each tenant has one
const CHUNKS = Math.max(1, env("CHUNKS", 100));
const STREAM_MS = env("STREAM_MS", 250);
const BODY_KB = env("BODY_KB", 32);
const WARM = env("WARM", 2 * CLIENTS);
// Three quarters over the even share: the calls fall on the tenants as unevenly as chance has it, so the cap
// is reached now and then (by 32 clients of 4 tenants, one time in twenty), without the wait for a slot
// being most of what is measured.
const TENANT_CONCURRENT = env("TENANT_CONCURRENT", Math.ceil((CLIENTS / TENANTS) * 1.75));
const CONCURRENT = env("CONCURRENT", CLIENTS);
/** How long the provider holds a reply of the bursts that end a load: long enough that a burst's calls are all there at once. */
const BURST_MS = Math.max(STREAM_MS, 200);
const SECRET = "the load test's secret";
const POOL_KEY = "load-pool-key";
const ADMIN = "load-admin-token";
const MODEL = "claude-sonnet-5-5"; // one with a price, so budgets and quotas hold
const ROOT = join(import.meta.dirname, "..");

// The reply to call `i`, the same in the stand-in provider and in the client that checks what came back: a
// stream of CHUNKS text deltas between a message_start and a message_delta whose usage is the call's own.

const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

function usageOf(i: number): Usage {
  return { input: 1000 + (i % 977), cacheRead: 100 * (i % 13), cacheWrite: 10 * (i % 7), output: 3 * CHUNKS + (i % 101) };
}

function head(i: number): string {
  const { input, cacheRead, cacheWrite } = usageOf(i);
  const usage = { input_tokens: input, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, output_tokens: 1 };
  return (
    event("message_start", { message: { id: `msg_load_${i}`, type: "message", role: "assistant", model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage } }) +
    event("content_block_start", { index: 0, content_block: { type: "text", text: "" } }) +
    event("ping", {})
  );
}

/** The deltas are every call's own: about the dozen tokens of text the API sends in one, not all ASCII. */
const DELTAS = Array.from({ length: CHUNKS }, (_, k) => Buffer.from(event("content_block_delta", { index: 0, delta: { type: "text_delta", text: ` part ${k} of the reply, "quoted" and with a line's end\n and an é` } })));
const MIDDLE = Buffer.concat(DELTAS);

function tail(i: number): string {
  return event("content_block_stop", { index: 0 }) + event("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: usageOf(i).output } }) + event("message_stop", {});
}

/** The stand-in provider, a process of its own: `node bench/gateway-load.ts upstream` prints its URL and serves until killed. */
async function upstream(): Promise<void> {
  const stats = { requests: 0, wrong: [] as string[], most: 0, mostOf: {} as Record<string, number> };
  /** The calls whose replies it sent whole, and when (the same call again when it was tried again): for the failures' accounts. */
  const finished: [number, number][] = [];
  let inflight = 0;
  const tenants = new Map<string, number>();
  const server = createServer((req, res) => {
    if (req.method === "GET") {
      // What it saw; and with /reset the most at once counted anew, for the bursts to be counted alone.
      res.end(JSON.stringify(req.url === "/finished" ? finished : stats));
      if (req.url === "/reset") Object.assign(stats, { most: 0, mostOf: {} });
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const i = Number(req.headers["x-load-call"]);
      const tenant = String(req.headers["x-load-tenant"]);
      stats.requests++;
      // What must hold of every request, said once each (the first few): the client fails on any.
      const wrong = (what: string) => stats.wrong.length < 5 && stats.wrong.push(`call ${i}: ${what}`);
      if (req.url !== "/v1/messages?beta=true") wrong(`the path was ${req.url}`);
      if (req.headers["x-api-key"] !== POOL_KEY || req.headers.authorization) wrong("the credential was not the pool's key alone");
      if (createHash("sha256").update(Buffer.concat(chunks)).digest("hex") !== req.headers["x-load-sha256"]) wrong("the body was not the bytes sent");
      stats.most = Math.max(stats.most, ++inflight);
      tenants.set(tenant, (tenants.get(tenant) ?? 0) + 1);
      stats.mostOf[tenant] = Math.max(stats.mostOf[tenant] ?? 0, tenants.get(tenant)!);
      res.once("close", () => {
        inflight--;
        tenants.set(tenant, tenants.get(tenant)! - 1);
      });
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_load_${i}` });
      // The start of the reply at once, then each chunk at its time from the start, the last with the reply's
      // end after STREAM_MS (or what a call of a burst asks for). A late timer doesn't make the stream longer:
      // the chunks that are due go together.
      res.write(head(i));
      const start = performance.now();
      const over = Number(req.headers["x-load-stream-ms"] ?? STREAM_MS);
      const due = (k: number) => start + ((k + 1) * over) / CHUNKS;
      let k = 0;
      const write = () => {
        if (res.destroyed) return;
        while (k < CHUNKS && due(k) <= performance.now()) res.write(DELTAS[k++]);
        if (k === CHUNKS) return void res.end(tail(i), () => finished.push([i, Date.now()]));
        setTimeout(write, Math.max(0, due(k) - performance.now()));
      };
      write();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  console.log(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
}

/** A child process to end with the scenario, and its first line on `stream` that `pattern` matches. */
function child(args: string[], childEnv: NodeJS.ProcessEnv, stream: "stdout" | "stderr", pattern: RegExp, onLine: (line: string) => void = (line) => process.stderr.write(`${line}\n`)): Promise<{ process: ChildProcess; match: RegExpExecArray }> {
  // Its environment is what it is given, and no more: no key of a real provider goes near it.
  const started = spawn(process.execPath, args, { cwd: ROOT, env: { PATH: process.env.PATH, ...childEnv }, stdio: ["ignore", "pipe", "pipe"] });
  return new Promise((resolve, reject) => {
    started.once("error", reject);
    started.once("exit", (code) => reject(new Error(`node ${args.join(" ")} ended with ${code} before it was up`)));
    started[stream === "stdout" ? "stderr" : "stdout"]!.pipe(process.stderr);
    createInterface(started[stream]!).on("line", (line) => {
      const match = pattern.exec(line);
      if (match) resolve({ process: started, match });
      else onLine(line);
    });
  });
}

async function end(started: ChildProcess, signal: "SIGTERM" | "SIGKILL" = "SIGTERM"): Promise<void> {
  if (started.exitCode !== null || started.signalCode !== null) return;
  started.kill(signal);
  await new Promise((done) => started.once("exit", done));
}

/** The CPU seconds a process has used, its own and the kernel's for it; undefined where /proc doesn't say (not Linux). */
function cpuSeconds(pid: number): number | undefined {
  try {
    // After the command's name, which may hold spaces: utime and stime are the 12th and 13th fields, in ticks of 1/100 s.
    const fields = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop()!.split(" ");
    return (Number(fields[11]) + Number(fields[12])) / 100;
  } catch {
    return undefined;
  }
}

interface Target {
  url: string;
  metricsUrl?: string;
  pid?: number;
}

const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? NaN;
const ms = (n: number) => `${n.toFixed(n < 10 ? 1 : 0)} ms`;
const spread = (took: number[]) => (took.sort((a, b) => a - b), `p50 ${ms(quantile(took, 0.5))}, p99 ${ms(quantile(took, 0.99))}, max ${ms(took.at(-1)!)}`);

/**
 * The task of call `i` and its tenant: scattered, so the tenants' calls in flight rise and fall. A hash
 * with its bits mixed: the product alone goes round the tasks, and so the tenants, as evenly as can be.
 */
function taskOf(i: number): number {
  let hash = Math.imul(i + 1, 2654435761);
  hash = Math.imul(hash ^ (hash >>> 15), 2246822519);
  return ((hash ^ (hash >>> 13)) >>> 0) % TASKS;
}
const tenantOf = (task: number) => `tenant-${task % TENANTS}`;

/** A request body as jig sends one, of BODY_KB: a model, a long conversation, spaces and escapes that a rewrite would lose. */
function bodyOf(i: number, padding: string): Buffer {
  return Buffer.from(`{"model":"${MODEL}",  "max_tokens":64000,"stream":true,"messages":[{"role":"user","content":"call ${i} é \\u00e9 ${padding}"}]}`);
}

async function json(url: string, credential: string): Promise<any> {
  const res = await fetch(url, { headers: { "x-api-key": credential } });
  if (res.status !== 200) throw new Error(`GET ${url}: ${res.status} ${await res.text()}`);
  return res.json();
}

/** What the clients make their calls with: each task's token, what fills a body, and their connections. */
interface Client {
  tokens: string[];
  padding: string;
  agent: Agent;
}

function newClient(): Client {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  // Every other task has a budget, as a task with maxCostUsd does: the gateway reads its spending before each call.
  const tokens = Array.from({ length: TASKS }, (_, task) => mintToken(SECRET, { tenant: tenantOf(task), task: `task-${task}`, exp, budgetUsd: task % 2 ? 1000 : null }));
  const padding = "The conversation so far, as long as a few turns of a coding task make it. ".repeat(Math.ceil((BODY_KB * 1024) / 75)).slice(0, BODY_KB * 1024);
  return { tokens, padding, agent: new Agent({ keepAlive: true, maxSockets: Infinity }) };
}

/**
 * How one request ended: with `error` when no reply came or it broke off (what came of it is in `body`),
 * or else whole, as HTTP has it, with its status; `exact` when it is a 200 of the bytes the provider sends
 * for the call. `first` and `ended` are when its first byte and its end came.
 */
interface Reply {
  status?: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
  error?: string;
  exact: boolean;
  first?: number;
  ended: number;
}

/** One request for call `i` of `task`, to a gateway or (`direct`) to the provider itself. It never rejects. */
function attempt(client: Client, target: Target, direct: boolean, i: number, task: number, streamMs?: number): Promise<Reply> {
  return new Promise((done) => {
    const body = bodyOf(i, client.padding);
    let first: number | undefined;
    const req = request(`${direct ? target.url : `${target.url}/anthropic`}/v1/messages?beta=true`, {
      method: "POST",
      agent: client.agent,
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": direct ? POOL_KEY : client.tokens[task],
        "x-load-call": String(i),
        "x-load-tenant": tenantOf(task),
        "x-load-sha256": createHash("sha256").update(body).digest("hex"),
        ...(streamMs !== undefined && { "x-load-stream-ms": String(streamMs) }),
        "content-length": String(body.length),
      },
    });
    req.on("error", (err) => done({ headers: {}, body: Buffer.alloc(0), error: err.message, exact: false, ended: performance.now() }));
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      const reply = (error?: string): Reply => ({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), error, exact: false, first, ended: performance.now() });
      res.on("data", (chunk: Buffer) => {
        first ??= performance.now();
        chunks.push(chunk);
      });
      res.on("error", (err) => done(reply(`its reply broke off: ${err.message}`)));
      res.on("end", () => {
        const ended = reply();
        // A reply cut short never ends for HTTP (its last chunk is missing), so this is one the client takes for whole.
        if (!res.complete) ended.error = "its reply broke off";
        else ended.exact = res.statusCode === 200 && ended.body.equals(Buffer.concat([Buffer.from(head(i)), MIDDLE, Buffer.from(tail(i))]));
        done(ended);
      });
    });
    req.end(body);
  });
}

/** True when two sums of the same amounts, added in another order or by Redis, are the same amount. */
const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/**
 * WARM calls unmeasured, then REQUESTS calls, CLIENTS at a time, to `targets` in turn (the gateways, or the
 * provider itself with `direct`), then the bursts at the caps and the checks, of them all. Answers what was
 * wrong, which is nothing when all is well.
 */
async function load(targets: Target[], provider: Target, direct: boolean): Promise<string[]> {
  const wrong: string[] = [];
  const failed = (what: string) => wrong.length < 10 && wrong.push(what);
  const client = newClient();
  const { tokens, agent } = client;
  const firstByte: number[] = [];
  const whole: number[] = [];
  const day = new Date().toISOString().slice(0, 10);
  /** The task of each call made, the bursts' too: what the spending is checked against. */
  const made: number[] = [];

  const call = async (i: number, task = taskOf(i), streamMs?: number): Promise<void> => {
    made[i] = task;
    const start = performance.now();
    const reply = await attempt(client, targets[i % targets.length], direct, i, task, streamMs);
    if (reply.error) failed(`call ${i}: ${reply.error}`);
    else if (reply.status !== 200) failed(`call ${i}: ${reply.status} ${reply.body.toString().slice(0, 200)}`);
    else if (!reply.exact) failed(`call ${i}: its reply is not the bytes the provider sent`);
    else {
      firstByte.push(reply.first! - start);
      whole.push(reply.ended - start);
    }
  };

  let next = 0;
  const calls = (until: number) =>
    Promise.all(
      Array.from({ length: CLIENTS }, async () => {
        while (next < until) await call(next++);
      }),
    );
  await calls(WARM);
  firstByte.length = whole.length = 0;
  const before = targets.map(({ pid }) => (pid ? cpuSeconds(pid) : undefined));
  const others = { clients: process.cpuUsage(), provider: cpuSeconds(provider.pid!) };
  const from = performance.now();
  await calls(WARM + REQUESTS);
  const seconds = (performance.now() - from) / 1000;
  console.log(`  ${REQUESTS} calls, ${CLIENTS} at a time: ${Math.round(REQUESTS / seconds)}/s${STREAM_MS ? ` (the streams alone allow ${Math.round((CLIENTS * 1000) / STREAM_MS)}/s)` : ""}`);
  if (firstByte.length) console.log(`  to the first byte: ${spread(firstByte)}; to the end: ${spread(whole)}`);
  const used = targets.map(({ pid }, n) => (pid && before[n] !== undefined ? cpuSeconds(pid)! - before[n] : undefined));
  if (used.every((cpu) => cpu !== undefined) && used.length) {
    const total = used.reduce((sum, cpu) => sum + cpu!, 0);
    console.log(`  the gateway${used.length > 1 ? "s'" : "'s"} CPU: ${used.map((cpu) => `${cpu!.toFixed(2)} s`).join(" + ")}, ${((total * 1000) / REQUESTS).toFixed(2)} ms a call, so a core passes about ${Math.round(REQUESTS / total)} such calls a second`);
  }
  // Who was busy: a gateway near a whole core is what held the calls back; the clients or the provider near
  // one, and it is they that were measured; none of them, and the machine's cores were shared out.
  const share = (cpu: number | undefined) => (cpu === undefined ? "?" : `${Math.round((100 * cpu) / seconds)}%`);
  const clients = process.cpuUsage(others.clients);
  const providerUsed = others.provider === undefined ? undefined : cpuSeconds(provider.pid!)! - others.provider;
  console.log(`  of a core meanwhile: ${!direct ? `the gateway${used.length > 1 ? "s" : ""} ${used.map(share).join(" and ")}, ` : ""}the clients ${share((clients.user + clients.system) / 1e6)}, the provider ${share(providerUsed)}`);

  type Seen = { requests: number; wrong: string[]; most: number; mostOf: Record<string, number> };
  const atProvider = async (path = "") => (await (await fetch(provider.url + path)).json()) as Seen;
  const overCaps = ({ most, mostOf }: Seen) => {
    if (most > CONCURRENT) failed(`the provider held ${most} calls at once, over the cap of ${CONCURRENT}`);
    for (const [tenant, held] of Object.entries(mostOf)) if (held > TENANT_CONCURRENT) failed(`the provider held ${held} calls of ${tenant} at once, over its cap of ${TENANT_CONCURRENT}`);
  };
  /** How many calls waited for a slot, and for how long together, by the gateways' metrics. */
  const queue = async () => {
    let waited = 0;
    let seconds = 0;
    for (const { metricsUrl } of targets) {
      for (const line of (await (await fetch(`${metricsUrl}/metrics`)).text()).split("\n")) {
        // A call that never waited for a slot is in the bucket of 5 ms; the wait of those that did is in the sum.
        if (line.startsWith("jig_gateway_queue_seconds_sum")) seconds += Number(line.split(" ").pop());
        if (line.startsWith("jig_gateway_queue_seconds_bucket") && line.includes('le="0.005"')) waited -= Number(line.split(" ").pop());
        if (line.startsWith("jig_gateway_queue_seconds_count")) waited += Number(line.split(" ").pop());
      }
    }
    return { waited, seconds };
  };
  if (!direct) {
    // Of the calls so far, before the bursts, whose calls wait by design.
    const measured = await atProvider("/reset");
    overCaps(measured);
    const { waited, seconds: waitedSeconds } = await queue();
    console.log(`  at the provider at once: ${measured.most} of ${CONCURRENT} in all, ${Math.max(...Object.values(measured.mostOf))} of a tenant's ${TENANT_CONCURRENT}; ${waited} calls waited over 5 ms for a slot (${ms((waitedSeconds * 1000) / (WARM + REQUESTS))} a call over them all)`);
    // The caps, reached on purpose: twice a tenant's cap of calls at once, of each tenant alone, then twice
    // the cap for all, a tenant's after another's. The provider holds each reply long enough that all a
    // burst's calls let through are with it together.
    const burst = (tasks: number[]) => Promise.all(tasks.map((task) => call(next++, task, BURST_MS)));
    for (let tenant = 0; tenant < TENANTS; tenant++) await burst(Array.from({ length: 2 * TENANT_CONCURRENT }, () => tenant));
    await burst(Array.from({ length: 2 * CONCURRENT }, (_, k) => k % TENANTS));
  }
  agent.destroy();

  const seen = await atProvider();
  for (const what of seen.wrong) failed(`at the provider, ${what}`);
  if (seen.requests !== made.length) failed(`the provider had ${seen.requests} requests, not ${made.length}`);
  if (direct) return wrong;
  // In the bursts, exactly the caps: over one, and it is not kept; under, and a slot of an earlier call was
  // never given back (or the machine was so busy that a burst's calls came 200 ms apart: run it again).
  const cap = Math.min(CONCURRENT, TENANTS * TENANT_CONCURRENT);
  const tenantCap = Math.min(TENANT_CONCURRENT, CONCURRENT);
  overCaps(seen);
  if (seen.most < cap) failed(`the provider held ${seen.most} calls at once at most, where a burst of ${2 * CONCURRENT} should have had ${cap} let through: a slot was not given back`);
  for (let tenant = 0; tenant < TENANTS; tenant++) {
    const most = seen.mostOf[`tenant-${tenant}`] ?? 0;
    if (most < tenantCap) failed(`the provider held ${most} calls of tenant-${tenant} at once at most, where a burst of ${2 * TENANT_CONCURRENT} should have had ${tenantCap} let through: a slot was not given back`);
  }

  // What the gateway counted against what was sent: each task's, by its own token, and each tenant's day.
  const sent = Array.from({ length: TASKS }, () => ({ requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 }));
  for (const [i, task] of made.entries()) {
    const usage = usageOf(i);
    const total = sent[task];
    total.requests++;
    for (const field of ["input", "cacheRead", "cacheWrite", "output"] as const) total[field] += usage[field];
    total.costUsd += costOf(MODEL, usage)!;
  }
  const same = (who: string, counted: Record<string, number>, total: (typeof sent)[number]) => {
    const fields = Object.keys(total) as (keyof typeof total)[];
    if (!fields.every((field) => (field === "costUsd" ? close(counted[field], total[field]) : counted[field] === total[field]))) failed(`${who} was counted ${JSON.stringify(counted)}, and was sent ${JSON.stringify(total)}`);
  };
  await Promise.all(
    sent.map(async (total, task) => {
      const { requests, usage, costUsd, unpriced } = await json(`${targets[task % targets.length].url}/usage/task-${task}`, tokens[task]);
      same(`task-${task}`, { requests, ...usage, costUsd }, total);
      if (unpriced) failed(`task-${task} had ${unpriced} replies without a price`);
    }),
  );
  for (let tenant = 0; tenant < TENANTS; tenant++) {
    const total = { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 };
    sent.forEach((task, n) => n % TENANTS === tenant && (Object.keys(total) as (keyof typeof total)[]).forEach((field) => (total[field] += task[field])));
    // From the day the load began to today, should midnight (UTC) have come between.
    const counted = await json(`${targets[0].url}/usage?tenant=tenant-${tenant}&from=${day}&to=${new Date().toISOString().slice(0, 10)}`, ADMIN);
    same(`tenant-${tenant}`, counted.total, total);
  }

  // Nothing left: no call in flight or waiting on any gateway, and no read or write of Redis that failed.
  for (const { metricsUrl } of targets) {
    const lines = (await (await fetch(`${metricsUrl}/metrics`)).text()).split("\n");
    for (const line of lines) {
      if (/^jig_gateway_(inflight|waiting|state_errors_total|state_late_releases_total)(\{.*\})? [^0]/.test(line)) failed(`after the load, ${line}`);
      if (/^jig_gateway_requests_total\{.*status="(?!200")/.test(line)) failed(`after the load, ${line}`);
    }
  }
  if (!wrong.length) console.log(`  every body and reply byte for byte, the spending of ${TASKS} tasks and ${TENANTS} tenants as sent, bursts of twice the caps held to exactly ${cap} in all and ${tenantCap} of each tenant, nothing left in flight`);
  return wrong;
}

async function scenario(name: string, gateways: number, redis?: string): Promise<boolean> {
  console.log(`\n## ${name}`);
  const dir = mkdtempSync(join(tmpdir(), "jig-gateway-load-"));
  const prefix = `jig:load:${randomUUID()}:`;
  const children: ChildProcess[] = [];
  try {
    const provider = await child([fileURLToPath(import.meta.url), "upstream"], { CHUNKS: String(CHUNKS), STREAM_MS: String(STREAM_MS) }, "stdout", /^(http:\S+)$/);
    children.push(provider.process);
    const providerUrl = provider.match[1];
    const config: GatewayConfig = {
      listen: { port: 0 },
      metrics: { port: 0 },
      upstream: { baseUrl: providerUrl, keyEnv: ["LOAD_POOL_KEY"] },
      // Every limit a deployment sets is set, so each is checked on every call; only the caps are near enough to be reached.
      limits: { concurrent: CONCURRENT, requestsPerMinute: 60_000_000, tenantDefaults: { concurrent: TENANT_CONCURRENT, requestsPerMinute: 60_000_000, dailyUsd: 1_000_000, monthlyUsd: 1_000_000 } },
      adminTokenEnv: "LOAD_ADMIN",
      ...(redis && { state: { redis, prefix } }),
    };
    writeFileSync(join(dir, "gateway.json"), JSON.stringify(config));
    const prof = process.env.GATEWAY_PROF;
    if (prof) mkdirSync(prof, { recursive: true });
    const targets: Target[] = [];
    for (let n = 0; n < gateways; n++) {
      const flags = prof ? ["--cpu-prof", `--cpu-prof-dir=${prof}`, `--cpu-prof-name=${name.replace(/\W+/g, "-")}-${n}.cpuprofile`] : [];
      const gateway = await child([...flags, "server/gateway.ts", "--config", join(dir, "gateway.json")], { JIG_GATEWAY_SECRET: SECRET, LOAD_POOL_KEY: POOL_KEY, LOAD_ADMIN: ADMIN }, "stderr", /listening on (\S+) \(metrics=(\S+)\)/);
      children.push(gateway.process);
      targets.push({ url: gateway.match[1], metricsUrl: gateway.match[2], pid: gateway.process.pid });
    }
    const wrong = await load(gateways ? targets : [{ url: providerUrl }], { url: providerUrl, pid: provider.process.pid }, !gateways);
    if (redis && !wrong.length) {
      // The slots are leases in Redis: none may be left there either, once the gateways have given theirs back.
      const client = new Redis(redis);
      const left = (await Promise.all(["inflight", ...Array.from({ length: TENANTS }, (_, n) => `inflight:tenant-${n}`)].map((key) => client.command(["ZCARD", prefix + key])))) as number[];
      client.close();
      if (left.some(Boolean)) wrong.push(`slots left in Redis: ${left.join(", ")}`);
    }
    for (const what of wrong) console.log(`  WRONG: ${what}`);
    return !wrong.length;
  } finally {
    // The gateways first, and to their end, so each writes its profile.
    for (const started of children.reverse()) await end(started);
    if (redis) {
      const client = new Redis(redis);
      const keys = (await client.command(["KEYS", `${prefix}*`])) as string[];
      if (keys.length) await client.command(["DEL", ...keys]);
      client.close();
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

// The failures, with CHAOS=1: two gateways sharing a Redis of the script's own under the load above, the
// caps a little under what the clients ask for so that calls wait for slots throughout, and in turn
//   1. one gateway killed (SIGKILL) with replies in flight, and started again;
//   2. Redis stopped (SIGSTOP) for STALL_MS (3000), longer than a command waits for it, then let go on;
//   3. Redis killed and started again with nothing of what it held.
// The clients do as jig does: its SDK tries a call again twice when no reply begins (the connection fails, or
// a 429 or 5xx, after the reply's retry-after), and jig asks again, three times in all, when a reply breaks
// off. LEASE_MS (6000) is the state's leaseMs, ON_STATE_ERROR (closed) its onStateError. What must hold, by
// docs/server.md, and is checked:
//   - a call is answered whole, byte for byte, or fails where its client sees it: a reply cut short never
//     ends as a whole one does;
//   - what Redis has of each task's and tenant's spending is no less than what the provider sent for the
//     replies that ended whole while Redis could be reached (those that end while it can't may go
//     uncounted, and its restart forgets all before it), and no more than what the provider sent whole;
//   - the provider never holds more than the caps, but for the calls in flight when Redis forgot them
//     (twice the caps at most, while they last) and, with "open", each gateway's own caps over those of
//     Redis while it can't be reached;
//   - the killed gateway's slots are free again within leaseMs, and the slots a stall left taken within
//     leaseMs of its end; after all of it no slot is taken in Redis, no gateway has a call in flight or
//     waiting, bursts of twice the caps reach exactly the caps, and no gateway ended but the one killed.

const LEASE_MS = env("LEASE_MS", 6000);
const STALL_MS = env("STALL_MS", 3000);
const ON_STATE_ERROR = process.env.ON_STATE_ERROR === "open" ? "open" : "closed";
/** How far apart two processes may see the same moment, on a busy machine. */
const SLACK_MS = 1000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A port nothing listens on, for the Redis to come back to after its restart. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

/** A Redis of the script's own, with nothing kept on disk, as the tests' is. */
function startRedis(port: number, dir: string): Promise<ChildProcess> {
  const args = ["--port", String(port), "--bind", "127.0.0.1", "--requirepass", "jigtest", "--save", "", "--appendonly", "no", "--dir", dir];
  const started = spawn(process.env.REDIS_SERVER ?? "redis-server", args, { stdio: ["ignore", "pipe", "inherit"] });
  return new Promise((resolve, reject) => {
    started.once("error", (err) => reject(new Error(`redis-server could not be started (${err.message}): CHAOS=1 needs it on the PATH, or REDIS_SERVER`)));
    started.once("exit", (code) => reject(new Error(`redis-server ended with ${code} before it was up`)));
    createInterface(started.stdout!).on("line", (line) => /Ready to accept connections/.test(line) && resolve(started));
  });
}

async function chaos(): Promise<boolean> {
  const gatewayCount = 2;
  // Under what the clients ask for, so the queue and the caps are at work when each failure comes.
  const cap = env("CONCURRENT", Math.ceil(CLIENTS * 0.75));
  const tenantCap = env("TENANT_CONCURRENT", Math.ceil(CLIENTS / TENANTS) + 1);
  console.log(`\n## Two gateways sharing a Redis, failing in turn (onStateError: ${ON_STATE_ERROR}, leaseMs ${LEASE_MS}, caps ${cap} in all and ${tenantCap} a tenant)`);
  const wrong: string[] = [];
  const failed = (what: string) => wrong.length < 20 && wrong.push(what);
  const dir = mkdtempSync(join(tmpdir(), "jig-gateway-chaos-"));
  const prefix = `jig:chaos:${randomUUID()}:`;
  const children = new Set<ChildProcess>();
  const began = Date.now();
  const say = (line: string) => console.log(`  ${((Date.now() - began) / 1000).toFixed(1).padStart(5)} s  ${line}`);
  let probe: Redis | undefined;
  /** Gateways that were ended on purpose: any other that ends is what must not happen. */
  const ended = new Set<ChildProcess>();
  try {
    const port = await freePort();
    const redisUrl = `redis://:jigtest@127.0.0.1:${port}/1`;
    let redis = await startRedis(port, dir);
    children.add(redis);
    const provider = await child([fileURLToPath(import.meta.url), "upstream"], { CHUNKS: String(CHUNKS), STREAM_MS: String(STREAM_MS) }, "stdout", /^(http:\S+)$/);
    children.add(provider.process);
    const providerUrl = provider.match[1];

    // Each gateway says on stderr when Redis goes away and when it is back: between the two, and only then,
    // a reply's spending may go uncounted.
    const outages: { down: number; back?: number }[][] = [[], []];
    const gateways: { process: ChildProcess; target: Target }[] = [];
    const startGateway = async (n: number, listen = 0, metrics = 0) => {
      const config: GatewayConfig = {
        listen: { port: listen },
        metrics: { port: metrics },
        upstream: { baseUrl: providerUrl, keyEnv: ["LOAD_POOL_KEY"] },
        limits: { concurrent: cap, requestsPerMinute: 60_000_000, tenantDefaults: { concurrent: tenantCap, requestsPerMinute: 60_000_000, dailyUsd: 1_000_000, monthlyUsd: 1_000_000 } },
        adminTokenEnv: "LOAD_ADMIN",
        state: { redis: redisUrl, prefix, leaseMs: LEASE_MS, onStateError: ON_STATE_ERROR },
      };
      writeFileSync(join(dir, `gateway-${n}.json`), JSON.stringify(config));
      const onLine = (line: string) => {
        if (line.includes("Redis can't be reached")) outages[n].push({ down: Date.now() });
        if (line.includes("Redis is back") && outages[n].length) outages[n].at(-1)!.back = Date.now();
        say(`gateway ${n}: ${line.replace(/^jig gateway: /, "")}`);
      };
      const gateway = await child(["server/gateway.ts", "--config", join(dir, `gateway-${n}.json`)], { JIG_GATEWAY_SECRET: SECRET, LOAD_POOL_KEY: POOL_KEY, LOAD_ADMIN: ADMIN }, "stderr", /listening on (\S+) \(metrics=(\S+)\)/, onLine);
      children.add(gateway.process);
      gateway.process.once("exit", (code, signal) => ended.has(gateway.process) || failed(`gateway ${n} ended by itself (${signal ?? code})`));
      gateways[n] = { process: gateway.process, target: { url: gateway.match[1], metricsUrl: gateway.match[2], pid: gateway.process.pid } };
    };
    for (let n = 0; n < gatewayCount; n++) await startGateway(n);
    const targets = () => gateways.map(({ target }) => target);
    probe = new Redis(redisUrl);
    /** The leases in Redis taken longer ago than `ms`, by Redis's own clock: with `ms` 0 all, the ones that ended and were not yet swept away too. */
    const leases = async (ms: number, key = "inflight") => {
      const [seconds, micros] = (await probe!.command(["TIME"])) as string[];
      const now = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
      return Number(await probe!.command(["ZCOUNT", prefix + key, "-inf", now + LEASE_MS - ms]));
    };

    // The calls, as jig makes them. Behind a Service another try may reach the other replica: so here.
    const client = newClient();
    const attempts: { i: number; task: number; gateway: number; ended: number; whole: boolean }[] = [];
    const made: number[] = [];
    const tally = { whole: 0, gaveUp: 0, brokeOff: 0, unreached: 0, refused: {} as Record<string, number> };
    const asJig = async (i: number, task = taskOf(i), streamMs?: number): Promise<boolean> => {
      made[i] = task;
      for (let turn = 0; turn < 3; turn++) {
        if (turn) await sleep(500);
        for (let tries = 0; ; tries++) {
          const gateway = (i + turn + tries) % gatewayCount;
          const reply = await attempt(client, gateways[gateway].target, false, i, task, streamMs);
          const whole = !reply.error && reply.status === 200;
          attempts.push({ i, task, gateway, ended: Date.now(), whole });
          if (whole) {
            if (!reply.exact) failed(`call ${i}: a reply that ended as a whole one is not the bytes the provider sent (${reply.body.length} bytes of it)`);
            return true;
          }
          if (reply.status === 200) {
            tally.brokeOff++;
            break;
          }
          if (reply.status === undefined) tally.unreached++;
          else tally.refused[reply.status] = (tally.refused[reply.status] ?? 0) + 1;
          // With "closed" a gateway without its Redis answers 503; nothing else is refused under this load.
          if (reply.status !== undefined && !(reply.status === 503 && ON_STATE_ERROR === "closed")) failed(`call ${i}: ${reply.status} ${reply.body.toString().slice(0, 200)}`);
          if (tries === 2 || (reply.status !== undefined && reply.status < 500 && ![408, 409, 429].includes(reply.status))) return false;
          const after = Number(reply.headers["retry-after"]);
          await sleep(after > 0 && after <= 60 ? after * 1000 : 500 * 2 ** tries * (1 - Math.random() * 0.25));
        }
      }
      return false;
    };
    let next = 0;
    let stop = false;
    const clients = Promise.all(
      Array.from({ length: CLIENTS }, async () => {
        while (!stop) tally[(await asJig(next++)) ? "whole" : "gaveUp"]++;
      }),
    );

    type Seen = { requests: number; wrong: string[]; most: number; mostOf: Record<string, number> };
    /** What the provider held at once since the last time this asked, against `times` the caps. */
    const held = async (when: string, times = 1) => {
      const { most, mostOf } = (await (await fetch(`${providerUrl}/reset`)).json()) as Seen;
      const mostOfOne = Math.max(0, ...Object.values(mostOf));
      if (most > times * cap) failed(`${when}, the provider held ${most} calls at once, over ${times > 1 ? `${times} times ` : ""}the cap of ${cap}`);
      if (mostOfOne > times * tenantCap) failed(`${when}, the provider held ${mostOfOne} calls of one tenant at once, over ${times > 1 ? `${times} times ` : ""}its cap of ${tenantCap}`);
      say(`${when}, the provider held ${most} calls at once at most, ${mostOfOne} of one tenant${times > 1 ? ` (${times} times the caps allowed)` : ""}; ${tally.whole} calls answered whole so far, ${tally.gaveUp} given up`);
    };
    /**
     * Waits until every gateway that said Redis could not be reached, at `since` or later, has said it is
     * back. `all` when each must have said so: a stall longer than a command waits fails a command of each,
     * where a restart between two commands is one a gateway never hears of (it connects again for the next).
     */
    const back = async (since: number, all: boolean) => {
      const settled = () => outages.every((of) => (!all || of.some(({ down }) => down >= since)) && of.every(({ back }) => back !== undefined));
      if (!all) await sleep(300);
      for (const until = Date.now() + 15_000; !settled() && Date.now() < until; ) await sleep(20);
      if (!settled()) failed(`a gateway did not say within 15 seconds that Redis ${all ? "could not be reached and " : ""}was back`);
    };

    await sleep(2000);
    await held("before any failure");

    // 1. A gateway dies with replies in flight, and another is started in its place, at its address.
    const victim = gateways[1];
    ended.add(victim.process);
    const killed = Date.now();
    const dead = new Promise((done) => victim.process.once("exit", done));
    victim.process.kill("SIGKILL");
    const taken = (await probe.command(["ZRANGE", prefix + "inflight", 0, -1])) as string[];
    await dead;
    const { port: listen } = new URL(victim.target.url);
    const { port: metrics } = new URL(victim.target.metricsUrl!);
    await startGateway(1, Number(listen), Number(metrics));
    say(`gateway 1 was killed with ${taken.length} slots taken in Redis by the two, and listens again ${Date.now() - killed} ms later`);
    // The live gateway's replies end within their quarter second; what is left a second on was the dead one's.
    let left = 0;
    let freed: number | undefined;
    for (const until = killed + LEASE_MS + 5000; Date.now() < until; await sleep(50)) {
      const still = taken.length ? ((await probe.command(["ZMSCORE", prefix + "inflight", ...taken])) as (string | null)[]).filter((score) => score !== null).length : 0;
      if (Date.now() - killed < 1000 + STREAM_MS) left = still;
      else if (!still) {
        freed = Date.now() - killed;
        break;
      }
    }
    if (freed === undefined) failed(`slots of the killed gateway were still taken ${LEASE_MS + 5000} ms after it died, with leaseMs ${LEASE_MS}`);
    else if (freed > LEASE_MS + SLACK_MS) failed(`the killed gateway's slots were free only ${freed} ms after it died, with leaseMs ${LEASE_MS}`);
    say(`the killed gateway left ${left} slots taken, free again ${freed} ms after it died`);
    await sleep(1000);
    await held("through a gateway's death");

    // 2. Redis stops answering, for longer than a command waits, and then goes on with what it was sent.
    const stopped = Date.now();
    redis.kill("SIGSTOP");
    await sleep(STALL_MS);
    redis.kill("SIGCONT");
    const went = Date.now();
    await back(stopped, true);
    await sleep(1500);
    const stalled = await leases(1000 + STREAM_MS);
    let cleared = Date.now() - went;
    for (const until = went + LEASE_MS + 5000; (await leases(1000 + STREAM_MS)) > 0 && Date.now() < until; await sleep(50)) cleared = Date.now() - went;
    if (cleared > LEASE_MS + SLACK_MS) failed(`slots that Redis's stall left taken were free only ${cleared} ms after it ended, with leaseMs ${LEASE_MS}`);
    say(`Redis stopped for ${went - stopped} ms; 1.5 s after the gateways had it back ${stalled} slots were taken that no reply held, and none ${cleared} ms after it went on`);
    await held("through Redis's stall", ON_STATE_ERROR === "open" ? 1 + gatewayCount : 1);

    // 3. Redis dies and comes back empty. What it had of the spending is read first: after, it is gone.
    const day = new Date().toISOString().slice(0, 10);
    const readSpending = async () => ({
      tasks: (await Promise.all(Array.from({ length: TASKS }, (_, task) => json(`${gateways[0].target.url}/usage/task-${task}`, client.tokens[task])))) as { requests: number; usage: Usage; costUsd: number }[],
      tenants: (await Promise.all(Array.from({ length: TENANTS }, (_, tenant) => json(`${gateways[0].target.url}/usage?tenant=tenant-${tenant}&from=${day}&to=${new Date().toISOString().slice(0, 10)}`, ADMIN)))).map(({ total }) => total as Record<string, number>),
    });
    const finishedAtProvider = async () => (await (await fetch(`${providerUrl}/finished`)).json()) as [number, number][];
    /**
     * What Redis has against what it must: no less than the replies of `counted`, which ended whole at their
     * clients while their gateway had its Redis, and no more than those of `sent`, which the provider sent whole.
     */
    const account = (when: string, spending: Awaited<ReturnType<typeof readSpending>>, counted: number[], sent: number[]) => {
      const fields = ["requests", "input", "cacheRead", "cacheWrite", "output", "costUsd"] as const;
      const sum = (calls: number[], of: (task: number) => boolean) => {
        const total = { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, costUsd: 0 };
        for (const i of calls) {
          if (!of(made[i])) continue;
          const usage = usageOf(i);
          total.requests++;
          for (const field of ["input", "cacheRead", "cacheWrite", "output"] as const) total[field] += usage[field];
          total.costUsd += costOf(MODEL, usage)!;
        }
        return total;
      };
      const within = (who: string, has: Record<string, number>, of: (task: number) => boolean) => {
        const [least, most] = [sum(counted, of), sum(sent, of)];
        const short = fields.filter((field) => has[field] < least[field] && !(field === "costUsd" && close(has[field], least[field])));
        const over = fields.filter((field) => has[field] > most[field] && !(field === "costUsd" && close(has[field], most[field])));
        if (short.length) failed(`${when}, ${who} was counted ${JSON.stringify(has)}, less than the replies that ended whole with Redis there: ${JSON.stringify(least)}`);
        if (over.length) failed(`${when}, ${who} was counted ${JSON.stringify(has)}, more than the provider sent whole: ${JSON.stringify(most)}`);
      };
      spending.tasks.forEach(({ requests, usage, costUsd }, task) => within(`task-${task}`, { requests, ...usage, costUsd }, (of) => of === task));
      spending.tenants.forEach((total, tenant) => within(`tenant-${tenant}`, total, (of) => of % TENANTS === tenant));
      return spending.tasks.reduce((n, { requests }) => n + requests, 0);
    };
    /** How many of the replies `whole`, which ended whole at their clients, Redis has not counted, at the least: by each task's count. */
    const uncounted = (spending: Awaited<ReturnType<typeof readSpending>>, whole: number[]) =>
      spending.tasks.reduce((n, { requests }, task) => n + Math.max(0, whole.filter((i) => made[i] === task).length - requests), 0);
    const away = ({ gateway, ended }: (typeof attempts)[number]) => outages[gateway].some(({ down, back }) => ended >= down - SLACK_MS && ended <= (back ?? Infinity) + SLACK_MS);
    for (const [n, of] of outages.entries()) {
      for (const { down } of of) if (down < stopped || down > went + 5000) failed(`gateway ${n} could not reach Redis ${down - stopped} ms after it was stopped, ${down - went} ms after it went on`);
    }

    const read = Date.now();
    const before = await readSpending().catch((err: Error) => void failed(`before Redis's restart, the spending could not be read: ${err.message}`));
    const sentBefore = (await finishedAtProvider()).map(([i]) => i);
    if (before) {
      const whole = attempts.filter(({ whole, ended }) => whole && ended < read);
      const counted = account("before Redis's restart", before, whole.filter((attempt) => !away(attempt)).map(({ i }) => i), sentBefore);
      say(`Redis has counted ${counted} replies: of the ${whole.length} that ended whole so far, ${whole.filter(away).length} ended while a gateway could not reach it and may go uncounted (${uncounted(before, whole.map(({ i }) => i))} did, at the least)`);
    }
    await held("after the stall");
    const gone = Date.now();
    redis.kill("SIGKILL");
    await new Promise((done) => redis.once("exit", done));
    children.delete(redis);
    redis = await startRedis(port, dir);
    children.add(redis);
    say(`Redis was killed, and is up again, empty, ${Date.now() - gone} ms later`);
    await back(gone, false);
    await sleep(1500);
    await held("through Redis's restart", ON_STATE_ERROR === "open" ? 1 + gatewayCount : 2);
    await sleep(2000);
    await held("after Redis's restart");
    for (const [n, of] of outages.entries()) {
      for (const { down } of of) if (down > went + 5000 && (down < gone || down > gone + 5000)) failed(`gateway ${n} could not reach Redis ${down - gone} ms after its restart`);
    }

    // Then nothing is done to them: the calls end, and what is left must be nothing.
    stop = true;
    await clients;
    const quiet = Date.now();
    while ((await leases(0)) > 0 && Date.now() < quiet + LEASE_MS + 5000) await sleep(50);
    if (Date.now() - quiet > LEASE_MS + SLACK_MS) failed(`slots were still taken in Redis ${Date.now() - quiet} ms after the last call ended`);
    say(`the calls are over: ${tally.whole} answered whole, ${tally.gaveUp} given up after jig's tries (${tally.brokeOff} replies broke off, ${tally.unreached} requests met no gateway, refused: ${JSON.stringify(tally.refused)}); no slot is taken in Redis ${Date.now() - quiet} ms later`);
    // The caps, as after a load without failures: exactly reached, so kept and with no slot lost.
    await fetch(`${providerUrl}/reset`);
    const burst = async (tasks: number[]) => {
      for (const whole of await Promise.all(tasks.map((task) => asJig(next++, task, BURST_MS)))) if (!whole) failed("a call of the bursts that end the run was not answered");
    };
    for (let tenant = 0; tenant < TENANTS; tenant++) await burst(Array.from({ length: 2 * tenantCap }, () => tenant));
    await burst(Array.from({ length: 2 * cap }, (_, k) => k % TENANTS));
    client.agent.destroy();
    const seen = (await (await fetch(providerUrl)).json()) as Seen;
    for (const what of seen.wrong) failed(`at the provider, ${what}`);
    const [all, each] = [Math.min(cap, TENANTS * tenantCap), Math.min(tenantCap, cap)];
    if (seen.most !== all) failed(`in the bursts that end the run the provider held ${seen.most} calls at once at most, not the cap of ${all}`);
    for (let tenant = 0; tenant < TENANTS; tenant++) {
      if (seen.mostOf[`tenant-${tenant}`] !== each) failed(`in the bursts that end the run the provider held ${seen.mostOf[`tenant-${tenant}`]} calls of tenant-${tenant} at once at most, not its cap of ${each}`);
    }
    const after = await readSpending().catch((err: Error) => void failed(`after it all, the spending could not be read: ${err.message}`));
    const sentAfter = (await finishedAtProvider()).filter(([, at]) => at >= gone - SLACK_MS).map(([i]) => i);
    if (after) {
      // A reply that ended as Redis died may have been counted by the one that is gone.
      const whole = attempts.filter(({ whole, ended }) => whole && ended > gone + SLACK_MS);
      const counted = account("after it all", after, whole.filter((attempt) => !away(attempt)).map(({ i }) => i), sentAfter);
      say(`Redis has counted ${counted} replies since its restart: no fewer than the ${whole.filter((attempt) => !away(attempt)).length} that ended whole once the gateways had it back, no more than the ${sentAfter.length} the provider sent whole since`);
    }
    for (const [n, { process: gateway, target }] of gateways.entries()) {
      if (gateway.exitCode !== null || gateway.signalCode !== null) failed(`gateway ${n} is not running any more`);
      const lines = (await (await fetch(`${target.metricsUrl}/metrics`)).text()).split("\n");
      for (const line of lines) if (/^jig_gateway_(inflight|waiting)(\{.*\})? [^0]/.test(line)) failed(`after it all, on gateway ${n}, ${line}`);
      say(`gateway ${n}: ${lines.filter((line) => /^jig_gateway_(state_errors_total|state_late_releases_total)/.test(line)).join(", ") || "no error of its state"}`);
    }
    const slots = await Promise.all(["inflight", ...Array.from({ length: TENANTS }, (_, n) => `inflight:tenant-${n}`)].map((key) => leases(0, key)));
    if (slots.some(Boolean)) failed(`slots left in Redis: ${slots.join(", ")}`);
    if (!wrong.length) console.log("  every reply whole and byte for byte or failed in its client's sight, the spending within what was sent and what Redis could be told, the caps kept but as the docs say, no slot left, and no gateway down but the one killed");
    for (const what of wrong) console.log(`  WRONG: ${what}`);
    return !wrong.length;
  } finally {
    probe?.close();
    for (const started of children) ended.add(started);
    // A stopped Redis is ended all the same: SIGKILL needs no answer.
    for (const started of [...children].reverse()) await end(started, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  console.log(`node ${process.version}, ${cpus().length} cores; REQUESTS=${REQUESTS} CLIENTS=${CLIENTS} TASKS=${TASKS} TENANTS=${TENANTS} CHUNKS=${CHUNKS} STREAM_MS=${STREAM_MS} BODY_KB=${BODY_KB}`);
  if (process.env.CHAOS) process.exit((await chaos()) ? 0 : 1);
  const redis = process.env.JIG_TEST_REDIS_URL;
  const only = process.env.SCENARIOS?.split(",");
  const scenarios: [string, string, number, string?][] = [
    // What the clients and the provider do with no gateway between them: past this, it is they that are measured.
    ["direct", "No gateway: the clients to the provider", 0],
    ["memory", "One gateway, its state in memory", 1],
    ...(redis ? ([["redis1", "One gateway, its state in Redis", 1, redis], ["redis2", "Two gateways sharing the Redis", 2, redis]] as [string, string, number, string][]) : []),
  ];
  let well = true;
  for (const [id, name, gateways, state] of scenarios) {
    if (!only || only.includes(id)) well = (await scenario(name, gateways, state)) && well;
  }
  process.exit(well ? 0 : 1);
}

if (process.argv[2] === "upstream") await upstream();
else await main();
