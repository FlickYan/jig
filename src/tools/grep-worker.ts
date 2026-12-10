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
  /** Lines of surrounding context to include before and after each match (0 = matches only). */
  context?: number;
  /** Shared with grep.ts: 2n while the worker reads file n, and 2n + 1 while it matches the file's lines. */
  progress: Int32Array;
}

export interface SearchResult {
  shown: string[];
  shownMatches: number;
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
      if (/[dDwWsSbBnrtvf0-9pPuUxXcCk]/.test(next)) {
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface MatchedLine {
  lineNo: number;
  start: number;
  end: number;
}

/** Counts newlines in bytes[from..to) using C++ memchr without decoding the file to a JS string. */
function countNewlinesBytes(bytes: Buffer, from: number, to: number): number {
  let count = 0;
  for (let p = bytes.indexOf(10, from); p !== -1 && p < to; p = bytes.indexOf(10, p + 1)) count++;
  return count;
}

/** Counts newlines in text[from..to), advancing a line counter incrementally without slicing skipped lines. */
function countNewlinesBetween(text: string, from: number, to: number): number {
  let count = 0;
  for (let p = text.indexOf("\n", from); p !== -1 && p < to; p = text.indexOf("\n", p + 1)) count++;
  return count;
}

/** Appends matching lines and their merged ±context windows (with `--` group separators) without splitting the whole file. */
function appendWithContext(text: string, file: string, matches: MatchedLine[], ctx: number, shown: string[]): void {
  let lastPrintedLine = 0;
  let lastPrintedEnd = -1;
  const pushLine = (lineNo: number, start: number, end: number, isMatch: boolean) => {
    const raw = text.slice(start, end);
    const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const sep = isMatch ? ":" : "-";
    shown.push(`${file}${sep}${lineNo}${sep} ${clip(clean)}`);
    lastPrintedLine = lineNo;
    lastPrintedEnd = end;
  };

  for (let i = 0; i < matches.length; ) {
    // Group consecutive matches whose ±ctx windows overlap or touch.
    let groupEnd = i;
    while (groupEnd + 1 < matches.length && matches[groupEnd + 1].lineNo - ctx <= matches[groupEnd].lineNo + ctx + 1) {
      groupEnd++;
    }
    const first = matches[i];
    const last = matches[groupEnd];
    const matchLines = new Set<number>();
    for (let j = i; j <= groupEnd; j++) matchLines.add(matches[j].lineNo);

    // Walk backward up to `ctx` lines from `first.start`.
    let winStart = first.start;
    let winLine = first.lineNo;
    const minLine = Math.max(1, first.lineNo - ctx);
    while (winLine > minLine && winStart > 0) {
      const prevNl = text.lastIndexOf("\n", winStart - 2);
      winStart = prevNl === -1 ? 0 : prevNl + 1;
      winLine--;
    }

    if (shown.length > 0) {
      // Separate from an earlier file or a disjoint match group in the same file.
      if (lastPrintedLine === 0 || winLine > lastPrintedLine + 1) shown.push("--");
    }

    // Advance past any lines already printed (defensive against overlapping edges).
    while (winLine <= lastPrintedLine && lastPrintedEnd !== -1) {
      const nl = text.indexOf("\n", winStart);
      if (nl === -1) break;
      winStart = nl + 1;
      winLine++;
    }

    const maxLine = last.lineNo + ctx;
    let cursor = winStart;
    let lineNo = winLine;
    while (lineNo <= maxLine && cursor <= text.length) {
      const nl = text.indexOf("\n", cursor);
      const end = nl === -1 ? text.length : nl;
      // Don't emit a phantom empty trailing line after a file's final `\n` as after-context.
      if (nl === -1 && cursor === text.length && !matchLines.has(lineNo)) break;
      pushLine(lineNo, cursor, end, matchLines.has(lineNo));
      if (nl === -1) break;
      cursor = nl + 1;
      lineNo++;
    }
    i = groupEnd + 1;
  }
}

function runJob(job: SearchJob): SearchResult {
  const { files, cwd, pattern, flags, context = 0, progress } = job;
  const regex = new RegExp(pattern, flags);
  const literal = requiredLiteral(pattern);
  const caseInsensitive = flags.includes("i");
  const literalBuf = literal && !caseInsensitive ? Buffer.from(literal, "utf8") : undefined;
  const literalJumpRe = literal && caseInsensitive ? new RegExp(escapeRegExp(literal), "gi") : undefined;
  // Whole-file fast-reject skips line splitting on non-matching files when no literal jump scanner applies.
  // Skip when `$` or negative lookarounds could interact with CRLF/newline boundaries differently than per-line test.
  const canWholeReject = !literal && !pattern.includes("$") && !pattern.includes("(?!") && !pattern.includes("(?<!");
  const wholeRegex = canWholeReject ? new RegExp(pattern, `${flags}m`) : undefined;

  const shown: string[] = [];
  let shownMatches = 0;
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
    if (literalBuf) {
      let hit = bytes.indexOf(literalBuf);
      if (hit === -1) continue;
      if (context === 0) {
        // Zero-decode byte-level jump-to-match: only decode candidate lines containing `literalBuf`.
        // Safe in UTF-8 because 0x0A ('\n') never appears inside any multi-byte character.
        let lineNo = 1;
        let countedFrom = 0;
        while (hit !== -1) {
          const prevNl = hit > 0 ? bytes.lastIndexOf(10, hit - 1) : -1;
          const lineStart = prevNl === -1 ? 0 : prevNl + 1;
          const nextNl = bytes.indexOf(10, hit + literalBuf.length);
          const lineEnd = nextNl === -1 ? bytes.length : nextNl;
          lineNo += countNewlinesBytes(bytes, countedFrom, lineStart);
          countedFrom = lineStart;
          const line = bytes.subarray(lineStart, lineEnd).toString("utf8");
          if (regex.test(line)) {
            total++;
            if (shownMatches < MAX_MATCHES) {
              shownMatches++;
              const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
              shown.push(`${file}:${lineNo}: ${clip(clean)}`);
            }
          }
          if (nextNl === -1) break;
          hit = bytes.indexOf(literalBuf, nextNl + 1);
        }
        continue;
      }
    }
    const text = bytes.toString("utf8");
    if (wholeRegex && !wholeRegex.test(text)) continue;

    const fileMatches: MatchedLine[] | undefined = context > 0 ? [] : undefined;
    const recordMatch = (lineNo: number, start: number, end: number, line: string) => {
      total++;
      if (shownMatches < MAX_MATCHES) {
        shownMatches++;
        if (fileMatches) {
          fileMatches.push({ lineNo, start, end });
        } else {
          const clean = line.endsWith("\r") ? line.slice(0, -1) : line;
          shown.push(`${file}:${lineNo}: ${clip(clean)}`);
        }
      }
    };

    if (literal && !caseInsensitive) {
      // Ripgrep-style jump-to-match: jump directly between literal hits via SIMD indexOf instead of
      // slicing and regex-testing every non-matching line in large files.
      let lineNo = 1;
      let countedFrom = 0;
      let searchFrom = 0;
      while (searchFrom < text.length) {
        const hit = text.indexOf(literal, searchFrom);
        if (hit === -1) break;
        const prevNl = text.lastIndexOf("\n", hit);
        const lineStart = prevNl === -1 ? 0 : prevNl + 1;
        const nextNl = text.indexOf("\n", hit);
        const lineEnd = nextNl === -1 ? text.length : nextNl;
        lineNo += countNewlinesBetween(text, countedFrom, lineStart);
        countedFrom = lineStart;
        const line = text.slice(lineStart, lineEnd);
        if (regex.test(line)) recordMatch(lineNo, lineStart, lineEnd, line);
        if (nextNl === -1) break;
        searchFrom = nextNl + 1;
      }
    } else if (literalJumpRe) {
      // Case-insensitive jump-to-match using V8's JIT Irregexp literal scanner.
      let lineNo = 1;
      let countedFrom = 0;
      literalJumpRe.lastIndex = 0;
      for (;;) {
        const hit = literalJumpRe.exec(text);
        if (!hit) break;
        const prevNl = text.lastIndexOf("\n", hit.index);
        const lineStart = prevNl === -1 ? 0 : prevNl + 1;
        const nextNl = text.indexOf("\n", hit.index);
        const lineEnd = nextNl === -1 ? text.length : nextNl;
        lineNo += countNewlinesBetween(text, countedFrom, lineStart);
        countedFrom = lineStart;
        const line = text.slice(lineStart, lineEnd);
        if (regex.test(line)) recordMatch(lineNo, lineStart, lineEnd, line);
        if (nextNl === -1) break;
        literalJumpRe.lastIndex = nextNl + 1;
      }
    } else {
      // General regex without a required literal: scan lines with indexOf("\n") (no full split array).
      let lineNo = 1;
      let start = 0;
      while (start <= text.length) {
        const nl = text.indexOf("\n", start);
        const end = nl === -1 ? text.length : nl;
        const line = text.slice(start, end);
        if (regex.test(line)) recordMatch(lineNo, start, end, line);
        if (nl === -1) break;
        start = nl + 1;
        lineNo++;
      }
    }

    if (fileMatches && fileMatches.length > 0) {
      appendWithContext(text, file, fileMatches, context, shown);
    }
  }
  return { shown, shownMatches, total };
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
