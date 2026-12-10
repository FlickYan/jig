import { constants } from "node:buffer";
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, ftruncateSync, lstatSync, openSync, readSync, realpathSync, renameSync, rmSync, type Stats, statSync, writeFileSync } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { context } from "../context.ts";
import { jigHome } from "../paths.ts";

/**
 * Resolves a path from the model against the project root and refuses anything outside it and the
 * directories added with --add-dir. The check is lexical, so a symlink inside can still lead out: reading
 * may follow one, as commands can read what it leads to too, but not to what the sandbox hides from them
 * (see assertVisible), and resolveForChange checks changes by real path.
 */
export function resolveInRoot(root: string, path: string, dirs: string[] = []): string {
  const abs = resolve(root, path);
  if (!isInside(root, abs) && !dirs.some((dir) => isInside(dir, abs))) {
    const also = dirs.length ? ` and in ${dirs.join(", ")}` : "";
    throw new Error(`${path} is outside the working directory (${root}). File tools only work inside it${also}.`);
  }
  return abs;
}

/**
 * resolveInRoot for a file write_file or edit_file will change, checked again by where it really leads.
 * These tools run in jig's own process, out of the sandbox's reach, so a symlink in the project (a cloned
 * repository can hold one, a command can make one) would otherwise take a change to any file the user
 * can write, without a question in edits mode. A git directory's config and hooks are refused too, and
 * the files that tell git where they are: git runs the programs they name, outside the sandbox. Those of a
 * .git directory by name, and what the sandbox locks (`locked`, see sandbox.ts's lockedGitPaths). A command
 * left running in the background could still swap a link between this check and the write.
 */
export async function resolveForChange(root: string, path: string, dirs: string[] = [], hidden: string[] = [], locked: string[] = []): Promise<string> {
  const abs = resolveInRoot(root, path, dirs);
  const real = await realTarget(abs);
  if (!real) throw new Error(`${path} leads through a broken symlink. Change the file it should point to instead.`);
  const hiding = hiddenTest(hidden, [root, ...dirs], true)(real);
  if (hiding) throw hiddenError(path, hiding); // first, so the message doesn't say where it is
  const allowed = await Promise.all([root, ...dirs].map((dir) => realTarget(dir)));
  if (!allowed.some((dir) => dir && isInside(dir, real))) {
    const also = dirs.length ? ` and in ${dirs.join(", ")}` : "";
    throw new Error(`${path} leads through a symlink to ${real}, outside the working directory (${root}). File tools only change files inside it${also}.`);
  }
  // Inside, for a hook in a locked hooks directory; without case, as isGitControl.
  if (isGitControl(real) || locked.some((path) => isInside(path.toLowerCase(), real.toLowerCase()))) {
    throw new Error(`${path} is a git directory's config or a hook, or tells git where they are, which can make git run programs outside the sandbox. The file tools don't change these; if the change is needed, ask the user to make it.`);
  }
  return abs;
}

/**
 * Refuses a path that hiddenTest hides, wherever its symlinks lead: one the settings hide, and given `roots`,
 * one in jig's own directory.
 */
export async function assertVisible(abs: string, path: string, hidden: string[] = [], roots?: string[]): Promise<void> {
  if (!hidden.length && !roots) return;
  const real = await realTarget(abs);
  const hiding = real && hiddenTest(hidden, roots)(real);
  if (hiding) throw hiddenError(path, hiding);
}

/**
 * What hides a path from the file tools: the settings (hiddenPaths), its being in jig's own directory, or,
 * for a change, its being in jig's skills.
 */
export type Hiding = "settings" | "own" | "skills";

/** The session's own places, by real path: the project, then the --add-dir directories, and the home directory. */
export interface Places {
  roots: string[];
  home?: string;
}

/**
 * Those of the session's own places that a hidden path holds, which it doesn't hide: the roots in it, and
 * the home directory only beside the project, in it too and holding no root, as the local runner's data
 * directory holds a task's work/ and home/ (see server/runners/local.ts). A user who hides the folder
 * holding their home directory meant all of it hidden, ~/.ssh too, the project elsewhere or in it (~/code,
 * which alone is kept), and a folder added with --add-dir (~/notes) keeps only itself. One in another of
 * them is left to that one, which shows what is in it as it was (a home directory in the project would
 * otherwise be shown read-only).
 */
export function keptIn(path: string, { roots, home }: Places): string[] {
  const inPath = (place: string) => place !== path && isInside(path, place);
  const kept = roots.filter(inPath);
  const [project] = roots;
  if (project && home && inPath(project) && inPath(home) && !roots.some((root) => isInside(home, root))) kept.push(home);
  return [...new Set(kept)].filter((place, _, all) => !all.some((other) => other !== place && isInside(other, place)));
}

/**
 * What hides a real path from the file tools, if anything, as the sandbox hides it from commands: the
 * paths the settings hide, but for the session's own places where one holds them (see keptIn), and given
 * the directories the tools work in (`roots`, the project and the --add-dir ones), jig's own directory
 * (see sandbox.ts's ownRules). Its sessions and snapshots hold copies of other projects' files, and of
 * hidden ones, and a link a command made in the project led read_file and grep there. Its skills stay readable, as they do to commands, but a `change` there is refused, as
 * commands can't make one either: each skill is offered in every project, and in a home-directory project
 * write_file could plant one. Only where they really lie in it, though: the sandbox binds them read-only
 * at their place there, so skills linked out of it (to a dotfiles repository, say) are as writable to
 * commands as anything else where the link leads, and so to the file tools. The roots that lie in jig's
 * directory stay as they were (a project there is a skill being written, say). jig's own changes in the
 * project, which the user approves, go by the settings alone (see skill-store.ts's assertInProject).
 * Worked out once, to check many files against (see firstVisible, and skills.ts's discoverSkills, which
 * can't wait for it).
 */
export function hiddenTest(hidden: string[], roots?: string[], change = false): (real: string) => Hiding | undefined {
  const reals = (list: string[]) => list.map((path) => realTargetSync(path)).filter((path) => path !== undefined);
  const places = { roots: reals(roots ?? []), home: realTargetSync(homedir()) };
  const paths = reals(hidden).map((path) => ({ path, kept: keptIn(path, places) }));
  const home = roots && realTargetSync(jigHome());
  const linked = home && realTargetSync(join(home, "skills"));
  const skills = home && linked && isInside(home, linked) ? linked : undefined;
  const inside = home ? reals(roots ?? []).filter((dir) => isInside(home, dir)) : [];
  return (real) => {
    if (paths.some(({ path, kept }) => isInside(path, real) && !kept.some((place) => isInside(place, real)))) return "settings";
    if (!home || inside.some((dir) => isInside(dir, real))) return undefined;
    if (skills && isInside(skills, real)) return change ? "skills" : undefined;
    return isInside(home, real) ? "own" : undefined;
  };
}

export function hiddenError(path: string, hiding: Hiding): Error {
  if (hiding === "settings") return new Error(`${path} is hidden by the user's settings. Don't try to get around it.`);
  if (hiding === "skills") {
    return new Error(`${path} leads into jig's own skills, which the file tools read but don't change, as commands can't: each is offered in every project. To save a skill, propose it with propose_skill if you have it, or ask the user.`);
  }
  return new Error(`${path} leads into jig's own directory, which is hidden but for its skills: it holds copies of other projects' files. Don't try to get around it.`);
}

/**
 * Where a path really leads, every symlink resolved. A path that doesn't exist yet leads where it would be
 * created: its nearest existing ancestor's real path, plus the rest. Undefined for a broken link, since
 * writing through one creates whatever it points to, and that can't be resolved here.
 */
export async function realTarget(abs: string): Promise<string | undefined> {
  let existing = abs;
  while (!(await lstat(existing).catch(() => null)) && dirname(existing) !== existing) existing = dirname(existing);
  const real = await realpath(existing).catch(() => undefined);
  return real && join(real, relative(existing, abs));
}

/** realTarget, for the snapshots, the sandbox and hiddenTest, which can't wait for it. */
export function realTargetSync(abs: string): string | undefined {
  const there = (path: string) => {
    try {
      return !!lstatSync(path, { throwIfNoEntry: false });
    } catch {
      return false; // ENOTDIR: a file is where a directory on the way would be
    }
  };
  let existing = abs;
  while (!there(existing) && dirname(existing) !== existing) existing = dirname(existing);
  try {
    return join(realpathSync(existing), relative(existing, abs));
  } catch {
    return undefined;
  }
}

/**
 * Whether a real path is a git directory's config or one of its hooks, or a file that tells git where to
 * find them: a .git file (a worktree's or a submodule's pointer to its git directory, or one planted where
 * there was none) and commondir. A submodule's (under .git/modules) and a worktree's (under .git/worktrees)
 * count too, and so does a worktree's gitdir, which names the worktree's .git file: the sandbox reads it to
 * know which .git file to lock (sandbox.ts's gitControl). Any of them can make git run a program
 * (core.fsmonitor, a pre-commit hook) the next time the user or jig runs git, and grep and glob run git
 * outside the sandbox. A bare repository's are left alone: setting up a server's hooks can be the task.
 */
export function isGitControl(real: string): boolean {
  const parts = real.toLowerCase().split(sep); // macOS's file systems usually ignore case
  const at = parts.indexOf(".git");
  if (at === -1) return false;
  const rest = parts.slice(at + 1);
  if (!rest.length) return true;
  if (rest[0] === "modules" || rest[0] === "worktrees") return rest.includes("hooks") || [...GIT_CONFIG, "gitdir"].includes(rest.at(-1) ?? "");
  return rest[0] === "hooks" || (rest.length === 1 && GIT_CONFIG.includes(rest[0]));
}

/** The files in a git directory that hold its config or say where it is. */
const GIT_CONFIG = ["config", "config.worktree", "commondir"];

/**
 * Options for the git that jig runs itself in a project (listing files for grep and glob, finding the
 * repository), in its own process where the sandbox doesn't reach. A repository's config can name
 * programs for git to run, and a command the model ran may have set one: core.fsmonitor runs on every
 * ls-files. So that is off, and hooks with it; the commands jig runs start nothing else the config names.
 * Run it with withoutKeys() as well.
 */
export const SAFE_GIT = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];

// jig's own credentials. The commands the model runs never need them, and they shouldn't see them: in
// the Terminal-Bench runs the model printed the environment with `env` to look around, which put the key
// into the conversation and the logs, and a prompt injection could send it somewhere instead.
const PRIVATE_ENV = ["DEEPSEEK_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY"];

/**
 * jig's environment (the run's, see context.ts), or `env`, without its credentials, for commands and for the
 * git it runs in a project.
 */
export function withoutKeys(env: NodeJS.ProcessEnv = context().env ?? process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !PRIVATE_ENV.includes(name)));
}

/** Whether an absolute path is root itself or below it. */
export function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
}

/**
 * Fails with a message the model can act on if `abs` is missing or isn't a regular file. Opening a named
 * pipe a command made would wait for a writer, in a thread that Ctrl+C, --time-limit and a kill can't stop
 * (exiting waits for it too), and a link to a device such as /dev/zero would never end.
 */
export async function assertFile(abs: string, path: string): Promise<Stats> {
  const info = await stat(abs).catch(() => null);
  if (!info) throw new Error(`File not found: ${path}`);
  if (info.isDirectory()) throw new Error(`${path} is a directory. Use glob or bash (e.g. ls) to see what is in it.`);
  if (!info.isFile()) throw new Error(`${path} isn't a regular file (a named pipe or a device, say), so the file tools don't open it. Use bash instead.`);
  return info;
}

/**
 * A regular file's text, at most its first `max` bytes, or undefined if the path leads to anything else, or
 * nowhere. jig reads some files outside the sandbox that a command, or a cloned repository, can put in
 * place: AGENTS.md, skills, the settings, git's files that say where its config is. A named pipe there
 * would block the read until something wrote to it, and a link to a device such as /dev/zero would never
 * end, and either would hang jig until it was killed. So only a regular file is opened, without waiting,
 * and checked again once open, in case something else took its place in between.
 */
export function readRegularFile(path: string, max = Infinity): string | undefined {
  const file = readRegularBytes(path, max);
  // A character the cut ends halfway through is left out, rather than shown as U+FFFD.
  return file && new TextDecoder("utf-8", { ignoreBOM: true }).decode(file.bytes, { stream: file.bytes.length < file.size });
}

/** readRegularFile's bytes, not decoded, and the file's size when it was opened. */
export function readRegularBytes(path: string, max = Infinity): { bytes: Buffer; size: number } | undefined {
  // Any path stat fails on leads nowhere: throwIfNoEntry covers only a missing one, and a link to itself
  // (ELOOP), which a cloned repository can hold, or a folder jig can't search (EACCES) would throw.
  try {
    if (!statSync(path).isFile()) return undefined;
  } catch {
    return undefined;
  }
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const size = info.size;
    const bytes = Buffer.alloc(Math.min(size, max));
    let read = 0;
    while (read < bytes.length) {
      const n = readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break; // it got shorter meanwhile
      read += n;
    }
    return { bytes: bytes.subarray(0, read), size };
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes text to the file a path leads to, through its links, if that is a regular file or nothing yet (it
 * is then made), and returns false, writing nothing, if it is anything else. readRegularFile's rule, for a
 * file jig read a while before: a command may have put a named pipe in its place since, and writing to that
 * would have jig wait for a reader for good. So it is opened without waiting, and checked again once open,
 * before anything in it changes.
 */
export function writeRegularFile(path: string, text: string): boolean {
  if (statSync(path, { throwIfNoEntry: false })?.isFile() === false) return false;
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENXIO") return false; // a named pipe no one reads
    throw error;
  }
  try {
    if (!fstatSync(fd).isFile()) return false;
    ftruncateSync(fd);
    writeFileSync(fd, text);
    return true;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes a file, from outside the sandbox, where a command can put something in its place: to a new file
 * beside it, then renamed over it. Writing to a symlink or a hard link there would change a file of the
 * user's, and to a named pipe would have jig wait for a reader for good, while a rename replaces any of
 * them. A reader never sees half a file either. Only the file itself: a directory on the way to it is still
 * followed.
 */
export function writeAnew(path: string, text: string): void {
  const temp = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, text, { flag: "wx" }); // "wx": never through a file already there
  try {
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true }); // or each failed write would leave one behind
    throw error;
  }
}

/**
 * The version (modification time and size) of each file as the model last saw it. write_file uses it to
 * refuse overwriting a file the model hasn't read, or one that changed since it did: a formatter, a
 * command or the user may have edited it, and a blind overwrite would undo their change.
 */
export class FileVersions {
  private readonly seen = new Map<string, string>();

  /** Call after the model reads or writes a file. Pass the stats taken before reading it, if any. */
  async record(abs: string, info?: Stats): Promise<void> {
    this.seen.set(abs, versionOf(info ?? (await stat(abs))));
  }

  /** After the files changed under the model (an /undo), so it must read them again. */
  forget(): void {
    this.seen.clear();
  }

  async assertCurrent(abs: string, path: string): Promise<void> {
    const seen = this.seen.get(abs);
    if (!seen) throw new Error(`You haven't read ${path} yet. Read it with read_file before changing it.`);
    if (versionOf(await stat(abs)) !== seen) {
      throw new Error(
        `${path} has changed since you last read it (a command, a formatter or the user may have edited it). ` +
          "Read it again before changing it.",
      );
    }
  }
}

function versionOf(info: Stats): string {
  return `${info.mtimeMs}:${info.size}`;
}

/**
 * A file's text, for edit_file and write_file to change. Only UTF-8 is read: decoded as UTF-8, another
 * encoding's characters outside ASCII become U+FFFD, and writing the text back would put U+FFFD in their
 * place all through the file, also in lines the change never touched (an é in a Latin-1 file, say). So a
 * file in another encoding is refused, and the model is told to change it with a command. So is a file
 * with more bytes than V8's longest string, before it is read: it may not fit in one, and reading it
 * whole could take all of a container's memory.
 */
export async function readUTF8(abs: string, path: string): Promise<string> {
  const { size } = await stat(abs);
  if (size > constants.MAX_STRING_LENGTH) {
    throw new Error(
      `${path} is ${Math.round(size / 1e6)} MB, too big for the file tools to change. ` +
        "Change it with bash instead, e.g. with sed.",
    );
  }
  const bytes = await readFile(abs);
  if (isUTF16(bytes)) throw utf16Error(path);
  const text = decodeUTF8(bytes);
  if (text === undefined) {
    throw new Error(
      `${path} isn't UTF-8 (it may be Latin-1 or Windows-1252), and the file tools only write UTF-8: its other ` +
        "characters outside ASCII would change too. Change it with bash instead, e.g. with sed, or iconv to convert it.",
    );
  }
  return text;
}

// Reused for non-streaming strict UTF-8 decoding (avoids allocating a new ICU TextDecoder per line in read_file).
let utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Bytes as UTF-8 text, or undefined if they aren't valid UTF-8. A byte order mark stays in the text, so
 * that writing it back keeps the mark. `partial` is for bytes cut off mid-text: a character they end
 * halfway through is left out rather than taken as invalid.
 */
export function decodeUTF8(bytes: Uint8Array, partial = false): string | undefined {
  try {
    if (partial) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: true });
    return utf8StrictDecoder.decode(bytes);
  } catch (err) {
    // Reset shared decoder after any error so no buffered state leaks into subsequent calls.
    if (!partial) utf8StrictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    // Other errors, such as text too long for a string, say nothing about the encoding.
    if ((err as { code?: string }).code === "ERR_ENCODING_INVALID_ENCODED_DATA") return undefined;
    throw err;
  }
}

/** Whether bytes start with UTF-16's byte order mark, little- or big-endian. */
export function isUTF16(bytes: Uint8Array): boolean {
  return (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
}

export function utf16Error(path: string): Error {
  return new Error(
    `${path} is UTF-16 text, and the file tools only handle UTF-8. Use bash instead: iconv -f UTF-16 -t UTF-8 ` +
      "shows it, and a script that reads and writes it as UTF-16 can change it.",
  );
}

/** Converts line endings to Windows style (\r\n). */
export function toCRLF(text: string): string {
  return text.replace(/\r?\n/g, "\r\n");
}

/** Whether most of a file's lines end in \r\n (SIMD fast-reject for LF-only files, zero-allocation pass otherwise). */
export function usesCRLF(text: string): boolean {
  const first = text.indexOf("\r\n");
  if (first === -1) return false;
  let crlf = 0;
  let lf = 0;
  // Count any LF-only lines before the first CRLF, then classify remaining lines in one pass.
  for (let i = text.indexOf("\n"); i !== -1 && i < first; i = text.indexOf("\n", i + 1)) lf++;
  for (let i = first + 1; i !== -1; i = text.indexOf("\n", i + 1)) {
    if (text.charCodeAt(i - 1) === 13) crlf++;
    else lf++;
  }
  return crlf > 0 && crlf >= lf;
}

/** Lines in a text, where a trailing newline ends the last line rather than starting another (zero-allocation). */
export function countLines(text: string): number {
  if (text === "") return 0;
  let lines = 1;
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) lines++;
  return text.charCodeAt(text.length - 1) === 10 ? lines - 1 : lines;
}

/** "1 line", "3 lines" */
export function lineCount(text: string): string {
  const n = countLines(text);
  return `${n} line${n === 1 ? "" : "s"}`;
}

/** Lines of a file in read_file's format: line numbers, a tab, the text. The first is at index `first` in the file. */
export function numbered(lines: string[], first: number): string {
  return lines.map((line, i) => `${String(first + i + 1).padStart(6)}\t${line}`).join("\n");
}
