// grep's reading and matching, run in a worker thread so that grep.ts can stop it. A regular expression can
// take exponentially long on some lines, and one running in jig's own thread can't be stopped at all, not
// even by Ctrl+C. The worker stays alive between clean searches (reused by grep.ts to skip ~50 ms V8 worker
// startup) and is terminated immediately on timeout or Ctrl+C.

import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const MAX_MATCHES = 200; // lines shown
const MAX_LINE_CHARS = 300;
const MAX_FILE_BYTES = 5_000_000;

export interface SearchJob {
  files: string[];
  cwd: string;
  pattern: string;
  flags: string;
  /** Shared with grep.ts: 2n while the worker reads file n, and 2n + 1 while it matches the file's lines. */
  progress: Int32Array;
}

export interface SearchResult {
  shown: string[];
  total: number;
}

/**
 * Extracts the longest required plain-text literal substring from `pattern` (ripgrep-style prefilter).
 * Returns undefined if the pattern uses alternation (`|`) or has no required literal run of >= 3 chars.
 * Guarantees zero false negatives: any line matching `pattern` MUST contain the returned substring.
 */
function requiredLiteral(pattern: string): string | undefined {
  let best = "";
  let cur = "";
  let depth = 0;
  let inClass = false;
  const flush = () => {
    if (cur.length > best.length) best = cur;
    cur = "";
  };
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\") {
      if (i + 1 >= pattern.length) {
        flush();
        break;
      }
      const next = pattern[++i];
      if (inClass || depth > 0) continue;
      if (/[dDwWsSbB0-9pPuUxXcCk]/.test(next)) {
        flush();
        continue;
      }
      const quant = pattern[i + 1];
      if (quant === "?" || quant === "*" || quant === "{") {
        flush();
        continue;
      }
      cur += next;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      flush();
      inClass = true;
      continue;
    }
    if (ch === "(") {
      flush();
      depth++;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === "|") {
      // Top-level alternation means no single branch is guaranteed required.
      if (depth === 0) return undefined;
      continue;
    }
    if (depth > 0) continue;
    if ("^$.*+?{}".includes(ch)) {
      flush();
      continue;
    }
    const quant = pattern[i + 1];
    if (quant === "?" || quant === "*" || quant === "{") {
      flush();
      continue;
    }
    cur += ch;
  }
  flush();
  return best.length >= 3 ? best : undefined;
}

function runJob(job: SearchJob): SearchResult {
  const { files, cwd, pattern, flags, progress } = job;
  const regex = new RegExp(pattern, flags);
  const literal = requiredLiteral(pattern);
  const caseInsensitive = flags.includes("i");
  const literalBuf = literal && !caseInsensitive ? Buffer.from(literal, "utf8") : undefined;
  // Whole-file fast-reject skips line splitting on non-matching files (~99% of a repo). Skip when `$`
  // or negative lookarounds could interact with CRLF/newline boundaries differently than per-line test.
  const canWholeReject = !pattern.includes("$") && !pattern.includes("(?!") && !pattern.includes("(?<!");
  const wholeRegex = canWholeReject ? new RegExp(pattern, `${flags}m`) : undefined;

  const shown: string[] = [];
  let total = 0;
  for (let n = 0; n < files.length; n++) {
    const file = files[n];
    Atomics.store(progress, 0, 2 * n);
    const full = resolve(cwd, file);
    // Size first: reading a big file only to skip it is how a search of a whole container ran out of
    // memory in the Terminal-Bench runs (the process was killed at the container's 2 GB limit).
    let info;
    try {
      info = statSync(full);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) continue;
    let bytes: Buffer;
    try {
      bytes = readFileSync(full);
    } catch {
      continue;
    }
    if (bytes.subarray(0, 8192).includes(0)) continue;
    Atomics.store(progress, 0, 2 * n + 1);
    // C++ SIMD Buffer.indexOf skips UTF-8 decoding and line splitting completely on non-matching files.
    if (literalBuf && bytes.indexOf(literalBuf) === -1) continue;
    const text = bytes.toString("utf8");
    if (wholeRegex && !wholeRegex.test(text)) continue;

    // Scan lines with indexOf("\n") instead of allocating a full split("\n") array.
    let lineNo = 1;
    let start = 0;
    while (start <= text.length) {
      const nl = text.indexOf("\n", start);
      const end = nl === -1 ? text.length : nl;
      const line = text.slice(start, end);
      if (regex.test(line)) {
        total++;
        if (shown.length < MAX_MATCHES) {
          const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
          shown.push(`${file}:${lineNo}: ${clip(clean)}`);
        }
      }
      if (nl === -1) break;
      start = nl + 1;
      lineNo++;
    }
  }
  return { shown, total };
}

// Support both one-shot workerData mode and reusable message mode (grep.ts).
if (workerData) {
  parentPort!.postMessage(runJob(workerData as SearchJob));
} else {
  parentPort!.on("message", (job: SearchJob) => {
    parentPort!.postMessage(runJob(job));
  });
}

function clip(line: string): string {
  return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
}
