// Admission for the model gateway: requests a minute (a token bucket) and requests in flight, for each
// tenant and for all of them together. A request over a limit waits in a queue that serves the tenants
// in turn, so one tenant flooding the gateway delays another's request by one slot at most (the state is
// asked for several of the flooder's slots at once while there is room, MOST_ASKED at most, and those
// that another tenant's requests, come meanwhile, would have had in their turns are kept back for them:
// see claims), and after the longest wait it is turned away with a time to try again. The counts are the
// State's (state.ts), in this process or in Redis, shared by several gateways; the queue is each
// gateway's own.

import { randomUUID } from "node:crypto";
import type { State } from "./state.ts";

export interface Limits {
  /** Requests a minute, refilled continuously. Left out: no limit. */
  requestsPerMinute?: number;
  /** How many requests can go at once after a quiet spell (default: requestsPerMinute). */
  burst?: number;
  /** Requests in flight at once, streaming replies included. Left out: no limit. */
  concurrent?: number;
  /** A tenant's quotas, in USD: what it may spend in a UTC day, and in a UTC month. Left out: no quota. */
  dailyUsd?: number;
  monthlyUsd?: number;
}

export interface LimiterOptions {
  /** For all tenants together: `concurrent` is the most the gateway sends upstream at once. */
  global: Limits;
  tenants?: Record<string, Limits>;
  /** For a tenant `tenants` doesn't name. */
  tenantDefaults?: Limits;
  /** How long a request may wait for its turn, in milliseconds. */
  maxWaitMs: number;
}

/**
 * A request let through, which must release its slot when its reply is over; or turned away, with `error`
 * when the state couldn't be reached rather than a limit being reached, and with `limit` when it waited
 * its longest: a rate's bucket had no room, or too many requests were in flight.
 */
export type Admission = { release(): void } | { retryAfter: number; error?: Error; limit?: "rate" | "concurrency" };

/** With shared state, how often the waiting requests try again when no release has been heard of. */
const POLL_MS = 250;

/** The most of one tenant's waiting requests the state is asked about at once. */
const MOST_ASKED = 16;

/**
 * The most rounds a slot stays kept back for a claimant whose requests all go through. A slot kept back is
 * taken in the state and nobody's here, so nothing renews its lease: past this it is its own tenant's after
 * all, long before a lease ends (a round is a round trip to the state).
 */
const MOST_ROUNDS_KEPT = 4;

/** A slot `id` that a round let tenant `from`, kept back for a request of `tenant` that came meanwhile; with each tenant's turn. */
interface Claim {
  index: number;
  tenant: string;
  from: string;
  fromIndex: number;
  id: string;
  /** The rounds it has been kept back for so far. */
  rounds: number;
}

interface Waiter {
  tenant: string;
  id: string;
  done(admission: Admission): void;
  timer?: NodeJS.Timeout;
}

export class Limiter {
  private readonly options: LimiterOptions;
  private readonly state: State;
  /** Requests this gateway let through whose reply is not over, and slots on their way back. */
  private flying = 0;
  private readonly releasing = new Set<Promise<void>>();
  /** Each tenant's waiting requests, first come first. */
  private readonly queues = new Map<string, Waiter[]>();
  /** The tenants in the order they take turns, and whose turn is next. */
  private order: string[] = [];
  private next = 0;
  /** Each waiting tenant's last answer from the state: how long until it may go. */
  private readonly waits = new Map<string, number>();
  private refill?: NodeJS.Timeout;
  private pumping = false;
  private again = false;

  constructor(options: LimiterOptions, state: State) {
    this.options = options;
    this.state = state;
    // Another gateway's request ended: a slot may be free.
    state.onRelease(() => this.queued && void this.pump());
  }

  /** Requests waiting for their turn here. */
  get queued(): number {
    return [...this.queues.values()].reduce((sum, queue) => sum + queue.length, 0);
  }

  /** Waits for `tenant`'s turn, up to the longest wait; a request whose client went away (`signal`) leaves the queue. */
  acquire(tenant: string, signal?: AbortSignal): Promise<Admission> {
    return new Promise((resolve) => {
      const waiter: Waiter = { tenant, id: randomUUID(), done: resolve };
      if (!this.queues.has(tenant)) {
        this.queues.set(tenant, []);
        this.order.push(tenant);
      }
      this.queues.get(tenant)!.push(waiter);
      const leave = (retryAfter: number, limit?: "rate" | "concurrency") => {
        if (this.remove(waiter)) resolve({ retryAfter, limit });
      };
      waiter.timer = setTimeout(() => {
        // A bucket says when it has room; a slot comes back whenever a reply ends.
        const wait = this.waits.get(tenant) ?? Infinity;
        leave(Math.max(1, Math.ceil((Number.isFinite(wait) ? wait : 1000) / 1000)), Number.isFinite(wait) ? "rate" : "concurrency");
      }, this.options.maxWaitMs);
      signal?.addEventListener("abort", () => leave(1), { once: true });
      void this.pump();
    });
  }

  /** Turns away everything still waiting, for a gateway that is closing. */
  close(): void {
    clearTimeout(this.refill);
    for (const queue of this.queues.values()) {
      for (const waiter of queue.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.done({ retryAfter: 1 });
      }
    }
  }

  /** Waits, up to `ms`, for the requests let through to have given their slots back. */
  async settle(ms: number): Promise<void> {
    for (const end = Date.now() + ms; (this.flying || this.releasing.size) && Date.now() < end; ) await new Promise((done) => setTimeout(done, 10));
  }

  /** `tenant`'s own limits and quotas: its entry in `tenants`, or else `tenantDefaults`. */
  tenantLimits(tenant: string): Limits {
    // Its own entry only: a tenant named "constructor" is no member of every object.
    const { tenants } = this.options;
    return (tenants && Object.hasOwn(tenants, tenant) ? tenants[tenant] : undefined) ?? this.options.tenantDefaults ?? {};
  }

  private limits(tenant: string): { tenant: Limits; global: Limits } {
    return { tenant: this.tenantLimits(tenant), global: this.options.global };
  }

  /** Takes `waiter` out of its queue; false if it had already left it. */
  private remove(waiter: Waiter): boolean {
    clearTimeout(waiter.timer);
    const queue = this.queues.get(waiter.tenant);
    const index = queue?.indexOf(waiter) ?? -1;
    if (index < 0) return false;
    queue!.splice(index, 1);
    return true;
  }

  /**
   * Lets through whoever can go, then sets a timer for when a bucket next has room (and, with shared
   * state, for a quarter second on: a slot another gateway gave back may have gone unheard). One runs at a
   * time; a call while one runs makes it go round again.
   */
  private async pump(): Promise<void> {
    if (this.pumping) return void (this.again = true);
    this.pumping = true;
    clearTimeout(this.refill);
    let soonest = Infinity;
    try {
      do {
        this.again = false;
        soonest = await this.serve();
      } while (this.again);
    } finally {
      this.pumping = false;
    }
    if (!this.queued) return;
    if (this.state.leaseMs) soonest = Math.min(soonest, POLL_MS);
    if (Number.isFinite(soonest)) this.refill = setTimeout(() => void this.pump(), Math.ceil(soonest)).unref();
  }

  /**
   * A request of each tenant in turn, starting after the last one served, until none can go; answers the
   * milliseconds until one may. The turn goes by tenant, not by request: a tenant with a thousand requests
   * waiting gets one slot, then the next tenant does.
   *
   * A round asks the state for all its requests at once, in the order of the turns, and the state answers
   * in that order (this process, or one connection to Redis, which runs what it is sent as it comes), so the
   * slots go as they would one question at a time; but the questions share a round trip, where with Redis
   * each used to wait for the one before, and a gateway let through one request for each turn of its event
   * loop, however much room there was. A round asks for one request of each tenant, and for twice as many
   * as the last (MOST_ASKED at most) once a round has let through all it asked for: a burst there is room
   * for is through in a few rounds. At the first that must wait it is one again, so a tenant at its limit
   * costs a question a round.
   *
   * A round of several of a tenant's requests must not take the room that another tenant's requests, come
   * while it was with the state, would have had, had all been asked for one at a time. `claims` says which
   * of a round's slots are kept back for them; the next round asks for those requests, and each slot kept
   * back is then given up for a request that found no room, kept back a round longer (MOST_ROUNDS_KEPT at
   * most) while its claimant
   * has more waiting than a round asks for, or its own tenant's after all.
   */
  private async serve(): Promise<number> {
    let soonest = Infinity;
    let depth = 1;
    /** The slots kept back so far, each for a request of its claimant's that this round asks for. */
    let carried: Claim[] = [];
    for (let served = true; served; ) {
      served = false;
      soonest = Infinity;
      // A tenant's first requests are not asked for while as many of its slots are kept back: one of those
      // is theirs, or the tenant waits its turn again.
      const kept = new Map<string, number>();
      for (const { from } of carried) kept.set(from, (kept.get(from) ?? 0) + 1);
      const asked: { index: number; tenant: string; id: string }[] = [];
      for (let rank = 0; rank < depth; rank++) {
        for (let i = 0; i < this.order.length; i++) {
          const index = (this.next + i) % this.order.length;
          const tenant = this.order[index];
          const waiter = this.queues.get(tenant)?.[rank + (kept.get(tenant) ?? 0)];
          if (waiter) asked.push({ index, tenant, id: waiter.id });
        }
      }
      const answers = await Promise.all(asked.map(({ tenant, id }) => this.state.admit(tenant, id, this.limits(tenant)).catch((err: Error) => err)));
      let room = true;
      /** What the state answered for request `id` of `tenant`, whose turn is `index`. */
      const answered = (index: number, tenant: string, id: string, answer: number | Error) => {
        const queue = this.queues.get(tenant) ?? [];
        // Not there any more if it left while the state answered.
        const waiter = queue.find((waiting) => waiting.id === id);
        if (answer instanceof Error) {
          room = false;
          if (waiter && this.remove(waiter)) waiter.done({ retryAfter: 1, error: answer });
          served = true;
          return;
        }
        if (answer > 0) {
          room = false;
          this.waits.set(tenant, answer);
          soonest = Math.min(soonest, answer);
          return;
        }
        served = true;
        // The slot is the tenant's, and goes to its first request waiting: the one asked for, but when
        // another gateway gave a slot back between two questions of a round, the one before it that was
        // told to wait. An id only names a slot, so the two change theirs. With none waiting (they left
        // while the state answered), the slot goes back.
        const first = queue[0];
        if (!first) {
          this.giveBack(tenant, id);
          return;
        }
        if (waiter && waiter !== first) waiter.id = first.id;
        first.id = id;
        this.remove(first);
        this.next = index + 1;
        this.grant(first);
      };
      // What becomes of the slots kept back, by what their claimants' requests of this round were answered.
      // One that found no room for all: a slot is given up, below, for each of the claimant's requests
      // still waiting, asked for by this round or not. All let through, and more of the claimant's waiting
      // than a round asks for: the slots stay kept back, as the room may yet end before those. Otherwise
      // (a rate or an error held the claimant, or none of its requests is left) they are their own
      // tenant's after all.
      const short: Claim[] = [];
      const still: Claim[] = [];
      const after: Claim[] = [];
      /** How many of each tenant's waiting requests a slot is already kept back or given up for. */
      const owed = new Map<string, number>();
      if (carried.length) {
        const told = new Map<string, { asked: number; through: number; refused: boolean; waiting: number }>();
        for (const [n, { tenant }] of asked.entries()) {
          if (!told.has(tenant)) told.set(tenant, { asked: 0, through: 0, refused: false, waiting: this.queues.get(tenant)!.length - (kept.get(tenant) ?? 0) });
          const of = told.get(tenant)!;
          of.asked++;
          if (answers[n] === Infinity) of.refused = true;
          if (answers[n] !== 0) continue;
          of.through++;
          of.waiting--;
        }
        for (const claim of carried) {
          const of = told.get(claim.tenant);
          if (!of || of.waiting <= 0 || !(of.refused || of.through === of.asked) || (!of.refused && ++claim.rounds > MOST_ROUNDS_KEPT)) {
            after.push(claim);
            continue;
          }
          of.waiting--;
          owed.set(claim.tenant, (owed.get(claim.tenant) ?? 0) + 1);
          (of.refused ? short : still).push(claim);
        }
      }
      // Before any slot is handed on: claims counts the requests still in their queues.
      const fresh = this.claims(asked, answers, kept, owed);
      for (const claim of after) answered(claim.fromIndex, claim.from, claim.id, 0);
      const back = new Set(fresh.map((claim) => claim.id));
      for (const [n, { index, tenant, id }] of asked.entries()) if (!back.has(id)) answered(index, tenant, id, answers[n]);
      // A slot kept back is nobody's until it is handed on or given up, and the request that was asked for
      // under its id (not always one of its tenant's first, which wait for it) must not ask under it
      // again: the state would answer that the slot is taken, as it is, and two requests would go on one.
      for (const { from, id } of fresh) {
        const holder = this.queues.get(from)?.find((waiting) => waiting.id === id);
        if (holder) holder.id = randomUUID();
      }
      // A slot given up goes back to the state with a request it is for asked for behind it, the two sent
      // together: the slot is that request's unless another gateway's comes between, or its tenant's own
      // limit holds it. The tenant that gave the slot up asks again with the next round, after the
      // other's turn, and has it back if it was no use.
      if (short.length) {
        // The claimant's first requests waiting, but those that a slot of its own is kept back for.
        const taken = new Map<string, number>();
        for (const { from } of [...still, ...fresh]) taken.set(from, (taken.get(from) ?? 0) + 1);
        const again = await Promise.all(
          short.map(async (claim) => {
            const n = taken.get(claim.tenant) ?? 0;
            taken.set(claim.tenant, n + 1);
            const id = this.queues.get(claim.tenant)?.[n]?.id;
            if (id === undefined) return undefined;
            this.giveBack(claim.from, claim.id);
            return { id, answer: await this.state.admit(claim.tenant, id, this.limits(claim.tenant)).catch((err: Error) => err) };
          }),
        );
        for (const [n, claim] of short.entries()) {
          const asked = again[n];
          if (asked) answered(claim.index, claim.tenant, asked.id, asked.answer);
          else answered(claim.fromIndex, claim.from, claim.id, 0); // it left while the state answered
        }
        room = false;
      }
      carried = [...still, ...fresh];
      depth = room ? Math.min(depth * 2, MOST_ASKED) : 1;
      // Each slot kept back needs its request asked for by the next round, whatever else had to wait.
      const claimed = new Map<string, number>();
      for (const { tenant } of carried) {
        claimed.set(tenant, (claimed.get(tenant) ?? 0) + 1);
        depth = Math.max(depth, claimed.get(tenant)!);
        served = true;
      }
    }
    // Tenants with nothing waiting leave the turns, so they don't pile up; but for the one served last, which
    // marks whose turn is next: a tenant that comes along goes before it has another.
    const last = this.order[this.next - 1];
    const kept = (tenant: string) => tenant === last || Boolean(this.queues.get(tenant)?.length);
    this.next = this.order.slice(0, this.next).filter(kept).length;
    this.order = this.order.filter(kept);
    for (const tenant of this.queues.keys()) {
      if (kept(tenant)) continue;
      this.queues.delete(tenant);
      this.waits.delete(tenant);
    }
    return soonest;
  }

  /**
   * The slots of a round to keep back for requests that came while it was with the state. One question at
   * a time, such a request would have been asked for after one more of another tenant's, and the next
   * after one more again; a round of several of a tenant's requests may have taken the last of the room
   * for all tenants before them. So the round's slots are shared out again as the turns would have: a
   * tenant with requests waiting that the round did not ask for, and none that it refused, claims the last
   * slot let to the tenant that has the most of the round, while that leaves that tenant with no fewer
   * than itself, a slot for each such request and the claimants in turn. `kept` are each tenant's requests
   * whose slots are kept back already, and `owed` those that such a slot is still for: no newcomers.
   *
   * Without a limit on the requests of all tenants in flight no tenant takes another's room, and nothing
   * is kept back; a rate's tokens can't be given back, so of the rate for all a round's requests keep
   * what they took.
   */
  private claims(asked: { index: number; tenant: string; id: string }[], answers: (number | Error)[], kept: Map<string, number>, owed: Map<string, number>): Claim[] {
    if (this.options.global.concurrent === undefined || this.order.length < 2) return [];
    const through = new Map<string, { index: number; ids: string[] }>();
    const refused = new Set<string>();
    for (const [n, { index, tenant, id }] of asked.entries()) {
      if (answers[n] !== 0) refused.add(tenant);
      else if (through.has(tenant)) through.get(tenant)!.ids.push(id);
      else through.set(tenant, { index, ids: [id] });
    }
    /** What each tenant has of the round: the slots it was let and not claimed of it, and those it claimed. */
    const has = new Map<string, number>();
    for (const [tenant, { ids }] of through) has.set(tenant, ids.length);
    const claimants: { index: number; tenant: string; waiting: number }[] = [];
    for (let i = 0; i < this.order.length; i++) {
      const index = (this.next + i) % this.order.length;
      const tenant = this.order[index];
      // Those left waiting once its slots of this round are handed out: they came after the round was asked.
      const waiting = (this.queues.get(tenant)?.length ?? 0) - (kept.get(tenant) ?? 0) - (has.get(tenant) ?? 0) - (owed.get(tenant) ?? 0);
      if (waiting > 0 && !refused.has(tenant)) claimants.push({ index, tenant, waiting });
    }
    const claims: Claim[] = [];
    for (let claimed = claimants.length > 0; claimed; ) {
      claimed = false;
      for (const claimant of claimants) {
        if (!claimant.waiting) continue;
        const own = has.get(claimant.tenant) ?? 0;
        let most: [string, { index: number; ids: string[] }] | undefined;
        for (const entry of through) if (entry[0] !== claimant.tenant && entry[1].ids.length && has.get(entry[0])! > (most ? has.get(most[0])! : own + 1)) most = entry;
        if (!most) continue;
        has.set(most[0], has.get(most[0])! - 1);
        has.set(claimant.tenant, own + 1);
        claimant.waiting--;
        claims.push({ index: claimant.index, tenant: claimant.tenant, from: most[0], fromIndex: most[1].index, id: most[1].ids.pop()!, rounds: 0 });
        claimed = true;
      }
    }
    return claims;
  }

  /** Gives slot `id` of `tenant` back to the state, which `settle` waits for; `then` once it is back, or wasn't taken. */
  private giveBack(tenant: string, id: string, then?: () => void): void {
    const releasing: Promise<void> = this.state
      .release(tenant, id)
      .catch(() => {})
      .finally(() => {
        this.releasing.delete(releasing);
        then?.();
      });
    this.releasing.add(releasing);
  }

  private grant(waiter: Waiter): void {
    const { tenant, id } = waiter;
    this.flying++;
    // A request that streams for long keeps its slot; one of a gateway that died loses it when its lease ends.
    const { leaseMs } = this.state;
    const renewal = leaseMs ? setInterval(() => void this.state.renew(tenant, id).catch(() => {}), leaseMs / 3).unref() : undefined;
    let released = false;
    waiter.done({
      release: () => {
        if (released) return;
        released = true;
        clearInterval(renewal);
        this.flying--;
        this.giveBack(tenant, id, () => void this.pump());
      },
    });
  }
}
