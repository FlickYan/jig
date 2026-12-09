import type Anthropic from "@anthropic-ai/sdk";
import type { SessionFile, Timing } from "./session.ts";
import { FileVersions } from "./tools/util.ts";

type MessageParam = Anthropic.Beta.BetaMessageParam;

/**
 * One conversation with the model: its messages, what the model has read in it, how many tokens it
 * takes up, and the session file that keeps it on disk.
 */
export class Conversation {
  readonly messages: MessageParam[] = [];
  versions = new FileVersions();
  /** Size in tokens: measured at the last model call, plus an estimate for anything added since. */
  tokens = 0;
  /** Text that must survive compaction, like the instructions of skills in use, by key. */
  readonly pinned = new Map<string, string>();
  private readonly session?: SessionFile;

  constructor(session?: SessionFile, messages: MessageParam[] = []) {
    this.session = session;
    this.messages.push(...messages);
    this.tokens = estimateTokens(messages);
  }

  get sessionPath(): string | undefined {
    return this.session?.path;
  }

  pin(key: string, text: string): void {
    this.pinned.set(key, text);
  }

  /** What the model is given besides the messages, for the session file to record. */
  describe(context?: { system: string; tools: Anthropic.Beta.BetaTool[] }): void {
    if (context) this.session?.describe(context);
  }

  /**
   * `timing` is how long the step that made the message took; `request`, in a task's message that holds
   * more (jig's notes, --overview's files), the request alone. Both go only to the session file.
   */
  push(message: MessageParam, timing?: Timing, request?: string): void {
    this.messages.push(message);
    this.tokens += estimateTokens(message.content);
    this.session?.write({ type: "message", ...timing, ...(request !== undefined && { request }), message });
  }

  /** Starts over from `messages`, after compaction. The session file still has the full history. */
  replace(messages: MessageParam[]): void {
    this.messages.splice(0, this.messages.length, ...messages);
    this.tokens = estimateTokens(messages);
    this.versions = new FileVersions(); // the files the model read are no longer in its context
    this.session?.write({ type: "compaction", messages });
  }
}

/**
 * Zero-allocation recursive estimate of JSON-serialized character length. Avoids allocating multi-MB
 * temporary strings via JSON.stringify on every Conversation.push() / replace() / compaction step.
 */
function estimatedJsonChars(value: unknown): number {
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case "string":
      return value.length + 2;
    case "number":
      return 8;
    case "boolean":
      return value ? 4 : 5;
    case "object": {
      if (Array.isArray(value)) {
        let sum = 2;
        for (let i = 0; i < value.length; i++) {
          if (i > 0) sum += 1;
          sum += estimatedJsonChars(value[i]);
        }
        return sum;
      }
      let sum = 2;
      let first = true;
      const obj = value as Record<string, unknown>;
      for (const key in obj) {
        if (!Object.hasOwn(obj, key)) continue;
        const val = obj[key];
        if (val === undefined) continue;
        if (!first) sum += 1;
        first = false;
        sum += key.length + 3 + estimatedJsonChars(val);
      }
      return sum;
    }
    default:
      return 4;
  }
}

/** A rough token count (about 4 characters per token), for what hasn't been measured by the API yet. */
export function estimateTokens(value: unknown): number {
  return Math.ceil(estimatedJsonChars(value ?? "") / 4);
}
