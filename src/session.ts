import type Anthropic from "@anthropic-ai/sdk";
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { projectDir } from "./paths.ts";

type MessageParam = Anthropic.Beta.BetaMessageParam;

/**
 * One line of a session file. A start begins with type and cwd, which paths.ts reads without the rest. Each
 * line after the start also has `at`, the time it was written. A task's message that holds more than the
 * request (jig's notes, --overview's files) has the request alone too (`request`), for listing sessions and
 * for `jig review`, which takes it as the task (see firstRequest).
 */
type Entry =
  | { type: "start"; cwd: string; model: string; date: string; system?: string; tools?: Anthropic.Beta.BetaTool[] }
  | ({ type: "message"; message: MessageParam; request?: string } & Timing)
  | { type: "compaction"; messages: MessageParam[] };

/**
 * How long the step behind a message took, in milliseconds, so a session shows where a task's time went:
 * the model call that wrote a reply (`ms`, retries included), or each tool call whose result the message
 * holds, by the call's id (`toolMs`; calls that only read run at the same time, so these can overlap).
 */
export interface Timing {
  ms?: number;
  toolMs?: Record<string, number>;
}

/** Where a project's sessions are kept: ~/.jig/sessions/<project key> (see projectKey). */
export function sessionDir(cwd: string): string {
  return projectDir("sessions", cwd);
}

/**
 * A conversation saved as JSON Lines: every message is appended the moment it exists, so a crash or
 * Ctrl+C loses nothing, and a compaction is recorded as an entry rather than by rewriting the file.
 */
export class SessionFile {
  readonly path: string;
  /** Written together with the first message, so a session nobody typed into leaves no file. */
  private start?: Entry;

  constructor(path: string, start?: Entry) {
    this.path = path;
    this.start = start;
  }

  static create(cwd: string, model: string): SessionFile {
    const stamp = new Date().toLocaleString("sv-SE").replace(" ", "T").replace(/:/g, "-");
    const path = join(sessionDir(cwd), `${stamp}-${Math.random().toString(16).slice(2, 6)}.jsonl`);
    return new SessionFile(path, { type: "start", cwd, model, date: new Date().toISOString() });
  }

  /** The project's session files, oldest first. */
  static list(cwd: string): string[] {
    const dir = sessionDir(cwd);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((name) => name.endsWith(".jsonl"))
      .sort()
      .map((name) => join(dir, name));
  }

  /**
   * Records what the model is given besides the messages, its system prompt and tools, with the start of
   * the session, for jig sessions export. A resumed session keeps the record it began with.
   */
  describe(context: { system: string; tools: Anthropic.Beta.BetaTool[] }): void {
    if (this.start?.type === "start") this.start = { ...this.start, ...context };
  }

  write(entry: Entry): void {
    if (this.start) {
      mkdirSync(dirname(this.path), { recursive: true });
      appendFileSync(this.path, `${JSON.stringify(this.start)}\n`);
      this.start = undefined;
    }
    const { type, ...rest } = entry;
    appendFileSync(this.path, `${JSON.stringify({ type, at: new Date().toISOString(), ...rest })}\n`);
  }

  /** The messages a session file ended with; with `whole`, every message it holds, as if never compacted. */
  static load(path: string, whole = false): MessageParam[] {
    if (!whole) {
      // Fast tail-read path for large compacted sessions: inspect the trailing 128 KiB first so
      // resuming a multi-megabyte session never reads or parses pre-compaction history.
      const tail = loadFromTailCompaction(path);
      if (tail !== undefined) return answerOpenToolCalls(tail);
    }

    const text = readFileSync(path, "utf8");
    let messages: MessageParam[] = [];
    let start = 0;

    if (!whole) {
      const found = findLastCompaction(text, 0);
      if (found) {
        messages = found.messages;
        start = found.nextStart;
      }
    }

    parseMessagesFrom(text, start, whole, messages);
    return answerOpenToolCalls(messages);
  }

  /**
   * The first thing the user asked in a session, for listing sessions and as `jig review`'s task: without the
   * notes and the files jig put before it, where the session says what the request was (see Entry).
   * Streams the file in 16 KiB chunks so listing hundreds of multi-megabyte sessions stops at the first
   * user line instead of reading every full session into memory.
   */
  static firstRequest(path: string): string {
    const CHUNK = 16_384;
    const fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(CHUNK);
    const decoder = new StringDecoder("utf8");
    let carry = "";
    const inspect = (line: string): string | undefined => {
      // Only a line that may hold a user's message is parsed, and checked as an entry: the start records the
      // tools, an MCP server's schemas among them, which can hold these words too.
      if (!line.includes('"role":"user"')) return undefined;
      let entry: Entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return undefined; // cut off by a crash mid-write, as in load
      }
      if (entry.type === "message" && entry.message.role === "user" && typeof entry.message.content === "string") {
        return entry.request ?? entry.message.content;
      }
      return undefined;
    };
    try {
      for (;;) {
        const bytesRead = readSync(fd, buf, 0, CHUNK, null);
        if (bytesRead === 0) break;
        const text = carry + decoder.write(buf.subarray(0, bytesRead));
        let start = 0;
        for (let nl = text.indexOf("\n"); nl !== -1; nl = text.indexOf("\n", start)) {
          const found = inspect(text.slice(start, nl));
          if (found !== undefined) return found;
          start = nl + 1;
        }
        carry = text.slice(start);
      }
      const tail = carry + decoder.end();
      if (tail) {
        const found = inspect(tail);
        if (found !== undefined) return found;
      }
    } finally {
      closeSync(fd);
    }
    return "";
  }
}

const TAIL_LOAD_BYTES = 131_072; // 128 KiB fast tail check for compacted sessions

function findLastCompaction(text: string, minLineStart: number): { messages: MessageParam[]; nextStart: number } | undefined {
  let searchEnd = text.length;
  while (searchEnd > minLineStart) {
    const hit = text.lastIndexOf('"type":"compaction"', searchEnd);
    if (hit < minLineStart) break;
    const prevNl = hit > 0 ? text.lastIndexOf("\n", hit - 1) : -1;
    const lineStart = prevNl === -1 ? 0 : prevNl + 1;
    if (lineStart < minLineStart) break;
    const nextNl = text.indexOf("\n", hit);
    const lineEnd = nextNl === -1 ? text.length : nextNl;
    try {
      const entry = JSON.parse(text.slice(lineStart, lineEnd)) as Entry;
      if (entry.type === "compaction" && Array.isArray(entry.messages)) {
        return { messages: [...entry.messages], nextStart: nextNl === -1 ? text.length : nextNl + 1 };
      }
    } catch {
      // Malformed or cut-off line; keep scanning earlier lines.
    }
    searchEnd = lineStart - 1;
  }
  return undefined;
}

function parseMessagesFrom(text: string, start: number, whole: boolean, messages: MessageParam[]): void {
  let pos = start;
  while (pos < text.length) {
    const nl = text.indexOf("\n", pos);
    const end = nl === -1 ? text.length : nl;
    if (end > pos) {
      let entry: Entry;
      try {
        entry = JSON.parse(text.slice(pos, end));
      } catch {
        pos = nl === -1 ? text.length : nl + 1;
        continue; // blank, or cut off by a crash mid-write
      }
      if (entry.type === "message") messages.push(entry.message);
      else if (entry.type === "compaction" && !whole) {
        messages.length = 0;
        messages.push(...entry.messages);
      }
    }
    if (nl === -1) break;
    pos = nl + 1;
  }
}

function loadFromTailCompaction(path: string): MessageParam[] | undefined {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= TAIL_LOAD_BYTES) return undefined;
    const buf = Buffer.allocUnsafe(TAIL_LOAD_BYTES);
    const bytesRead = readSync(fd, buf, 0, TAIL_LOAD_BYTES, size - TAIL_LOAD_BYTES);
    if (bytesRead <= 0) return undefined;
    const slice = buf.subarray(0, bytesRead);
    // Start strictly after the first complete newline byte so we never cut a line or multi-byte UTF-8 char.
    const firstNl = slice.indexOf(10);
    if (firstNl === -1) return undefined;
    const tailText = slice.subarray(firstNl + 1).toString("utf8");
    const found = findLastCompaction(tailText, 0);
    if (!found) return undefined;
    parseMessagesFrom(tailText, found.nextStart, false, found.messages);
    return found.messages;
  } finally {
    closeSync(fd);
  }
}

/**
 * If the session ended while tools were running, an assistant message has tool calls with no results, and
 * the API would reject the history. Answer them as interrupted, right after the calls. Not only at the end:
 * the answers aren't written to the file, so once a continued session goes on, the open calls are mid-file.
 */
export function answerOpenToolCalls(messages: MessageParam[]): MessageParam[] {
  return messages.flatMap((message, i) => {
    if (message.role !== "assistant" || typeof message.content === "string") return [message];
    const next = messages[i + 1]?.content;
    const answered = new Set(Array.isArray(next) ? next.flatMap((block) => (block.type === "tool_result" ? [block.tool_use_id] : [])) : []);
    const results = message.content
      .filter((block) => block.type === "tool_use")
      .filter((call) => !answered.has(call.id))
      .map((call) => ({
        type: "tool_result" as const,
        tool_use_id: call.id,
        content: "Not run: the session ended before this call ran.",
        is_error: true,
      }));
    return results.length ? [message, { role: "user" as const, content: results }] : [message];
  });
}
