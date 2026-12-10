import { writeFileSync } from "node:fs";
import { addUsage, type RunResult, type Usage } from "./agent.ts";
import type { CallModel } from "./model.ts";
import { costOf } from "./prices.ts";
import { writeAnew } from "./tools/util.ts";

/** Calls made by another model than the session's: --escalate, --reviewer, or --fallback-model. */
export interface Share {
  kind: "escalated" | "reviewed" | "fallback";
  model: string;
}

interface ShareTotals {
  model: string;
  modelCalls: number;
  usage: Usage;
}

/**
 * The mechanisms --stats counts, each time one fires: what jig did besides calling the model and running
 * the tools. A change to one of them can then be seen to run at all; in milestone 28, two candidates'
 * changes ran in none of their attempts, which only reading the sessions showed.
 */
export type Mechanism =
  // The model's calls (model.ts): a request the SDK sent again (a rate limit, an overload, a server error,
  // a timeout), and a reply jig asked for again because it broke off, went quiet, or its tool input wasn't JSON.
  | "retry.api"
  | "retry.brokeOff"
  | "retry.quiet"
  | "retry.malformed"
  // The loop (agent.ts): a summary replaced the conversation; stage-1 observation masking avoided a summary
  // LLM call; past --compact-at one failed, so the task went on as it was; the API said the conversation was
  // too long, so it was compacted and the call made again.
  | "compaction"
  | "compaction.masked"
  | "compaction.failed"
  | "compaction.tooLong"
  // A reply with no text or tool call, one cut off at the output limit (the model was asked to go on, or to
  // continue), one a safety classifier declined, and one retried on --fallback-model after a refusal.
  | "reply.empty"
  | "reply.continued"
  | "reply.refused"
  | "reply.fallback"
  // Tool calls that didn't run as asked: a repeat of an earlier call in the reply, a tool the request didn't
  // offer, a call cut off at the output limit, invalid input, and one the permission check refused (plan
  // mode, a deny rule, a subagent's call that would need asking, the user's no), which includes those the
  // CLI counts as needing an approval nobody was there to give; a PreToolUse hook's block, a PostToolUse
  // hook's report on a result, and output cut to its start and end to fit.
  | "call.repeat"
  | "call.notOffered"
  | "call.cutOff"
  | "call.invalid"
  | "call.refused"
  | "call.unapproved"
  | "hook.blocked"
  | "hook.feedback"
  | "output.truncated"
  // What --check-writes added to a write_file or edit_file result: a syntax error the change made, and lines
  // that look like placeholders for code left out, in a file write_file made much shorter. And a change it
  // didn't check with python3, node or bash, as the model couldn't have run that program unasked.
  | "write.syntaxError"
  | "write.placeholder"
  | "write.checkSkipped"
  // An edit_file call --tolerant-edits applied: its old_string matched one place only once typographic
  // punctuation, or trailing whitespace too, didn't count.
  | "edit.tolerant"
  // A bash result the test notes added a note to: its unittest or pytest run ran no tests.
  | "bash.noTests"
  // A Stop hook that sent the model back to work, and one that still would after MAX_STOP_BLOCKS times, or
  // on the last step, so the task ended anyway.
  | "hook.stopBlocked"
  | "hook.stopCapped"
  // --check's request, --reviewer's review and the problems it sent back (either skipped, too close to
  // --time-limit), --escalate's handover, the stop for repeating the same calls, and the wrap-up at --max-steps.
  | "check"
  | "check.skipped"
  | "review"
  | "review.skipped"
  | "review.problems"
  | "escalated"
  | "loop"
  | "wrapUp"
  // The budget notes' note after a step's tool results on the steps (and time) used, the one before the last
  // step instead, and one only the early notes gave, with less than half of the steps (and time) used.
  | "budgetNote"
  | "budgetNote.lastStep"
  | "budgetNote.early"
  // --finish-gate sending the model back at its first stop: a file changed after it last ran anything, or its
  // last test run failed; and not looking, too close to --time-limit.
  | "finishGate"
  | "finishGate.skipped"
  // --overview putting the project's files, or the files a task names, before the task; each named file it
  // showed; and a task it left one of those out of, as the model's own glob or read_file wouldn't show it.
  | "overview"
  | "overview.file"
  | "overview.skipped"
  // --keep-inputs: a file from before the task that a command's result said was gone or empty after it, with
  // its bytes in no other file; one it said so of without a copy; and one gone or empty that it kept quiet
  // about, as it had changed before that command, or another file held its bytes.
  | "inputs.lost"
  | "inputs.copySkipped"
  | "inputs.suppressed"
  // M35: --max-cost hard stop fired, and unexpected mid-session prompt cache drop (without compaction).
  | "costLimit"
  | "cache.break"
  // M40: one-shot self-correction nudge injected before hard-stopping a repeating tool loop.
  | "loop.nudged";

/**
 * Totals for a session in a JSON file (--stats), for scripts and evaluation harnesses: model calls,
 * tokens (subagents included), tool calls, and how often each Mechanism fired. It is rewritten after
 * every model call and every mechanism that fires, so a run that is killed, at a benchmark's time limit
 * say, still leaves its numbers behind.
 */
export class Stats {
  private readonly path: string;
  /** The path is in /dev or /proc, /dev/stdout say, so it is written to as it is. */
  private readonly direct: boolean;
  private readonly started = Date.now();
  private readonly primaryUsage: Usage = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  private hadMainCache = false;
  private compactedSinceCall = false;
  private readonly data: {
    model: string;
    /** Why the last task ended (as in RunResult), "error" if it failed, or null while it runs. */
    stop: RunResult["stop"] | "error" | null;
    error?: string;
    steps: number;
    modelCalls: number;
    subagentModelCalls: number;
    usage: Usage;
    /** Estimated USD spend across primary and auxiliary model shares, when all models are in prices.ts. */
    costUsd?: number;
    /** Fraction of input tokens served from prompt cache: cacheRead / (input + cacheWrite + cacheRead). */
    cacheHitRate?: number;
    /** With --escalate, once a model took over: its calls and tokens, which the totals include. */
    escalated?: ShareTotals;
    /** With --reviewer: the reviewer's calls and tokens, which the totals include. */
    reviewed?: ShareTotals;
    /** With --fallback-model: calls retried on refusal, which the totals include. */
    fallback?: ShareTotals;
    toolCalls: Record<string, number>;
    /** How often each mechanism fired, by name, subagents' and the reviewer's included; those that didn't are left out. */
    events: Partial<Record<Mechanism, number>>;
    seconds: number;
  };

  constructor(path: string, model: string) {
    this.path = path;
    // By where the path is, not by what is there: a command, even one an earlier run left in the background,
    // can put a link to a device or a named pipe anywhere it can write, but not in /dev or /proc.
    this.direct = /^\/(dev|proc)\//.test(path);
    this.data = {
      model,
      stop: null,
      steps: 0,
      modelCalls: 0,
      subagentModelCalls: 0,
      usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 },
      toolCalls: {},
      events: {},
      seconds: 0,
    };
    this.write();
  }

  /** The same model, with every call it makes counted; `share` says whose calls they are, if not the model's. */
  meter(callModel: CallModel, { subagent = false, share }: { subagent?: boolean; share?: Share } = {}): CallModel {
    return async (messages, signal, options) => {
      const turn = await callModel(messages, signal, options);
      if (subagent) this.data.subagentModelCalls++;
      else this.data.modelCalls++;
      addUsage(this.data.usage, turn.message.usage);
      if (share) {
        const totals = (this.data[share.kind] ??= { model: share.model, modelCalls: 0, usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } });
        totals.modelCalls++;
        addUsage(totals.usage, turn.message.usage);
      } else {
        addUsage(this.primaryUsage, turn.message.usage);
      }
      // Detect unexpected mid-session prompt cache collapse on the main loop (excluding deliberate compaction).
      if (!subagent && !share && !options?.summarize) {
        const read = turn.message.usage.cache_read_input_tokens ?? 0;
        const written = turn.message.usage.cache_creation_input_tokens ?? 0;
        if (this.hadMainCache && !this.compactedSinceCall && read === 0 && (turn.message.usage.input_tokens > 0 || written > 0)) {
          this.data.events["cache.break"] = (this.data.events["cache.break"] ?? 0) + 1;
        }
        if (read > 0 || written > 0) this.hadMainCache = true;
        this.compactedSinceCall = false;
      }
      this.recomputeMetrics();
      this.write();
      return turn;
    };
  }

  /** Total estimated USD cost across primary and auxiliary shares (0 when unpriced). */
  get costUsd(): number {
    return this.data.costUsd ?? 0;
  }

  private recomputeMetrics(): void {
    const totalIn = this.data.usage.input + this.data.usage.cacheWrite + this.data.usage.cacheRead;
    if (totalIn > 0) {
      this.data.cacheHitRate = Math.round((this.data.usage.cacheRead / totalIn) * 10_000) / 10_000;
    }
    const primary = costOf(this.data.model, this.primaryUsage);
    const shares = [this.data.escalated, this.data.reviewed, this.data.fallback].filter((s): s is ShareTotals => !!s);
    const shareCosts = shares.map((s) => costOf(s.model, s.usage));
    if (primary !== undefined && shareCosts.every((c) => c !== undefined)) {
      const sum = primary + shareCosts.reduce((acc, c) => acc + (c ?? 0), 0);
      this.data.costUsd = Math.round(sum * 1_000_000) / 1_000_000;
    }
  }

  toolCall(name: string): void {
    this.data.toolCalls[name] = (this.data.toolCalls[name] ?? 0) + 1;
  }

  /** Written at once: a run killed while the API is asked again, say, still shows that it was. */
  count(event: Mechanism): void {
    if (event === "compaction" || event === "compaction.masked") this.compactedSinceCall = true;
    this.data.events[event] = (this.data.events[event] ?? 0) + 1;
    this.write();
  }

  finish(result: RunResult): void {
    this.data.stop = result.stop;
    this.data.steps += result.steps;
    this.write();
  }

  failed(message: string): void {
    this.data.stop = "error";
    this.data.error = message;
    this.write();
  }

  /**
   * Written anew and renamed into place (see writeAnew): jig writes it outside the sandbox, often in the
   * project, where a command can put a symlink or a hard link in its place. A path in /dev or /proc,
   * /dev/stdout or a process substitution's /dev/fd/63 say, is written to as it is: jig can't make a file
   * there, or as root mustn't replace /dev/stdout with one. A named pipe anywhere else is replaced, as a
   * link is.
   */
  private write(): void {
    this.data.seconds = Math.round((Date.now() - this.started) / 100) / 10;
    const json = `${JSON.stringify(this.data, null, 2)}\n`;
    if (this.direct) writeFileSync(this.path, json);
    else writeAnew(this.path, json);
  }
}
