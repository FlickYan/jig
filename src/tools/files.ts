import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { context } from "../context.ts";
import { assertVisible, hiddenTest, isInside, resolveInRoot, SAFE_GIT, withoutKeys } from "./util.ts";

/** Directories that are never worth searching when nobody added them to git: walks and untracked files skip them. */
const SKIP_DIRS = new Set([
  ".git", "node_modules", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".tox", "dist", "build",
  ".next", "target",
]);
// What a walk of a path git ignores skips, when the model named that path: it asked for what is in there.
const GIT_ONLY = new Set([".git"]);
// Kernel file systems, which a walk of / (--add-dir / in a container) would otherwise wander through.
const PSEUDO_FILESYSTEMS = new Set(["/proc", "/sys", "/dev"]);

/**
 * How many files a walk lists and grep reads at most, and how many seconds grep may spend in one file. An
 * object, so that tests can lower them.
 */
export const searchLimits = { files: 20_000, seconds: 30 };

export interface FileList {
  /** Sorted: relative to root for files in the project, absolute for files in a directory added with --add-dir. */
  files: string[];
  /** A walk stopped at searchLimits.files, so there are more files than these. */
  capped: boolean;
  /** git took too long and was stopped (see gitOptions), so the files were walked, what it ignores included. */
  gitTimedOut: boolean;
}

/** What grep and glob add to their result when git took too long: the walk didn't leave out what git ignores. */
export function walkedNote(gitTimedOut: boolean): string {
  if (!gitTimedOut) return "";
  return `\n\n(git took over ${searchLimits.seconds}s to list the files, so they were walked instead, and files git ignores may be among them.)`;
}

/**
 * The files under `path` (a directory or a single file). In a git repository this is git's view of the
 * files, so .gitignore applies, and all of it: matching names is cheap, and grep limits what it reads
 * itself. Elsewhere it is a plain walk, which stops at the limit, since with --add-dir / it would walk the
 * whole system. A path git ignores is walked too, all of it but .git: git lists nothing in it, and the
 * model asked for it by name. A path the file tools hide is refused (see assertVisible), but a file in the
 * list can still be hidden, through a symlink say: the caller leaves those out with firstVisible, on only
 * the files it uses.
 */
export async function listFiles(root: string, path = ".", dirs: string[] = [], hidden: string[] = [], signal?: AbortSignal): Promise<FileList> {
  const abs = resolveInRoot(root, path, dirs);
  await assertVisible(abs, path, hidden, [root, ...dirs]);
  const info = await stat(abs).catch(() => null);
  if (!info) throw new Error(`No such file or directory: ${path}`);
  // Shown relative to the project, or in full in an --add-dir directory.
  const shown = isInside(root, abs) ? relative(root, abs) : abs;
  if (info.isFile()) return { files: [shown], capped: false, gitTimedOut: false };
  const git = { timedOut: false };
  const gitState = hasGitContext(abs) ? await gitDirState(abs, git, signal) : "outside";
  const ignored = gitState === "ignored";
  let files = gitState === "tracked" ? await gitFiles(abs, git, signal) : null;
  let capped = false;
  if (!files) {
    // A path git ignores that the model named is walked whole but for .git: most packages in node_modules
    // keep their code in dist/ or build/. Not the project or an --add-dir directory, which an enclosing
    // repository (a home directory's) may ignore whole: their own node_modules and dist/ weren't asked for.
    const named = ignored && ![root, ...dirs].some((dir) => resolve(dir) === abs);
    // One more than the limit, to tell there are more.
    files = await walk(abs, searchLimits.files + 1, named ? GIT_ONLY : SKIP_DIRS);
    capped = files.length > searchLimits.files;
    if (capped) files = files.slice(0, searchLimits.files);
  }
  const listed = shown ? files.map((file) => join(shown, file)) : files;
  return { files: listed.sort(), capped, gitTimedOut: git.timedOut };
}

/**
 * The first `limit` of the files, in their order, whose real path the file tools don't hide (see
 * hiddenTest): a link in the project, or the walk of / that --add-dir / allows, could reach a hidden one,
 * or jig's own directory. Resolves each unique parent directory's realpath once and only invokes per-file
 * realpath on symlinks — semantically identical to per-file realpath with far fewer kernel syscalls.
 */
export async function firstVisible(
  root: string,
  files: string[],
  limit: number,
  hidden: string[] = [],
  dirs: string[] = [],
): Promise<{ files: string[]; total: number }> {
  const hides = hiddenTest(hidden, [root, ...dirs]);
  const visible: string[] = [];
  const dirReal = new Map<string, string>();
  const resolveDir = async (dir: string): Promise<string> => {
    const cached = dirReal.get(dir);
    if (cached !== undefined) return cached;
    const real = await realpath(dir).catch(() => "");
    dirReal.set(dir, real);
    return real;
  };
  let looked = 0;
  for (; looked < files.length && visible.length < limit; looked++) {
    const file = files[looked];
    const abs = resolve(root, file);
    const info = lstatSync(abs, { throwIfNoEntry: false });
    if (!info) {
      visible.push(file);
      continue;
    }
    let real: string;
    if (info.isSymbolicLink()) {
      real = await realpath(abs).catch(() => "");
    } else {
      const parentReal = await resolveDir(dirname(abs));
      real = parentReal ? join(parentReal, basename(abs)) : "";
    }
    if (!real || !hides(real)) visible.push(file);
  }
  return { files: visible, total: visible.length + files.length - looked };
}

/**
 * The files under dir that git doesn't ignore, relative to dir, or null outside a git repository. git runs
 * in dir itself, so in a nested repository it is that repository's git. Tracked files are all listed: a
 * tracked build/ or target/ is part of the project, and SKIP_DIRS is for what nobody added. A git that took
 * too long sets git.timedOut.
 */
async function gitFiles(dir: string, git: { timedOut: boolean }, signal?: AbortSignal): Promise<string[] | null> {
  const [tracked, untracked] = await Promise.all([lsFiles(dir, ["--cached"], git, signal), lsFiles(dir, ["--others", "--exclude-standard"], git, signal)]);
  if (!tracked || !untracked) return null;
  const files: string[] = [];
  for (const file of [...tracked, ...untracked.filter((file) => !file.split("/").some((part) => SKIP_DIRS.has(part)))]) {
    const info = lstatSync(join(dir, file), { throwIfNoEntry: false });
    if (!info) continue; // --cached also lists files deleted since the last commit
    if (!info.isDirectory()) files.push(file);
    // A nested repository (a submodule, or a clone in the project) is one entry to git, so it is listed with
    // its own git, or walked where that fails: it is part of the project, so all of it. In a submodule that
    // was never checked out, git lists the directory itself, as "./".
    else if (resolve(dir, file) !== dir) {
      const nested = join(dir, file);
      for (const name of (await gitFiles(nested, git, signal)) ?? (await walk(nested, Infinity))) files.push(join(file, name));
    }
  }
  return files;
}

/**
 * Whether git ignores dir itself, tracks it, or dir is outside any git repository:
 * - "ignored": exit 0 (git ignores dir, e.g. node_modules/)
 * - "tracked": exit 1 (inside a git repo and not ignored)
 * - "outside": exit 128 or git missing/error (skip doomed git ls-files spawns)
 */
function gitDirState(dir: string, git: { timedOut: boolean }, signal?: AbortSignal): Promise<"ignored" | "tracked" | "outside"> {
  const args = [...SAFE_GIT, "check-ignore", "-q", "--", "."];
  return new Promise((resolve) => {
    execFile("git", args, gitOptions(dir, signal), (err) => {
      if (err?.killed) git.timedOut = true;
      if (!err) resolve("ignored");
      else if ((err as { code?: unknown }).code === 1) resolve("tracked");
      else resolve("outside");
    });
  });
}

function lsFiles(dir: string, which: string[], git: { timedOut: boolean }, signal?: AbortSignal): Promise<string[] | null> {
  const args = [...SAFE_GIT, "ls-files", ...which, "-z"];
  return new Promise((resolve) => {
    execFile("git", args, { ...gitOptions(dir, signal), maxBuffer: 64 * 1024 * 1024 }, (err, stdout) => {
      // killed is set only when the timeout stopped it, not when the task did.
      if (err?.killed) git.timedOut = true;
      resolve(err ? null : stdout.split("\0").filter(Boolean));
    });
  });
}

/**
 * How the git that lists files runs in dir. git waits for as long as a named pipe is where it reads (a
 * .gitignore, .git/info/exclude, a nested repository's config), and a command can make one: so it stops
 * with the task, or after the seconds grep may spend in one file, and the files are then walked, as
 * outside a repository. The walk lists only regular files, so it opens no pipe; it doesn't leave out what
 * git ignores either, so after a timeout grep and glob say so (walkedNote).
 */
function gitOptions(dir: string, signal?: AbortSignal) {
  return { cwd: dir, env: withoutKeys(), signal, timeout: searchLimits.seconds * 1000 };
}

/**
 * Fast O(depth) check for whether `dir` could possibly sit inside a git work tree: walks ancestors for a
 * `.git` entry unless `GIT_DIR` or `GIT_WORK_TREE` is explicitly set in the environment. Outside any git
 * repo, this skips spawning a doomed `git check-ignore` child process on every `listFiles` call.
 */
function hasGitContext(dir: string): boolean {
  const env = context().env ?? process.env;
  if (env.GIT_DIR || env.GIT_WORK_TREE) return true;
  const climb = (start: string): boolean => {
    let cur = start;
    for (;;) {
      try {
        if (lstatSync(join(cur, ".git"), { throwIfNoEntry: false })) return true;
      } catch {
        // ignore EACCES / ENOTDIR while climbing ancestors
      }
      const parent = dirname(cur);
      if (parent === cur) return false;
      cur = parent;
    }
  };
  if (climb(dir)) return true;
  try {
    const real = realpathSync(dir);
    if (real !== dir) return climb(real);
  } catch {
    // ignore broken or inaccessible target
  }
  return false;
}

const WALK_CONCURRENCY = 16;

/**
 * The files under `root`, relative to `root`, up to `limit` of them, leaving out the directories named in
 * `skip`. Uses bounded-concurrency BFS over `readdir` and carries relative path prefixes directly instead of
 * calling `path.relative()` on every file.
 */
async function walk(root: string, limit: number, skip = SKIP_DIRS): Promise<string[]> {
  const out: string[] = [];
  let level: { abs: string; rel: string }[] = [{ abs: root, rel: "" }];
  while (level.length > 0 && out.length < limit) {
    const next: { abs: string; rel: string }[] = [];
    for (let i = 0; i < level.length && out.length < limit; i += WALK_CONCURRENCY) {
      const batch = level.slice(i, i + WALK_CONCURRENCY);
      const listed = await Promise.all(batch.map((d) => readdir(d.abs, { withFileTypes: true })));
      for (let b = 0; b < batch.length && out.length < limit; b++) {
        const { abs: dir, rel: prefix } = batch[b];
        for (const entry of listed[b]) {
          if (out.length >= limit) break;
          const name = entry.name;
          const rel = prefix ? `${prefix}/${name}` : name;
          if (entry.isDirectory()) {
            const childAbs = join(dir, name);
            if (!skip.has(name) && !PSEUDO_FILESYSTEMS.has(childAbs)) next.push({ abs: childAbs, rel });
          } else if (entry.isFile()) {
            out.push(rel); // symlinks are skipped, so walks can't loop
          }
        }
      }
    }
    level = next;
  }
  return out;
}

/**
 * A glob from the model, made relative to `base`, the directory it is matched in: models often write
 * "./src/*.py" or an absolute path, which would otherwise match nothing.
 */
export function relativeGlob(glob: string, base: string): string {
  if (isAbsolute(glob)) return isInside(base, glob) ? relative(base, glob) : glob;
  return glob.replace(/^(\.\/)+/, "");
}

/** Converts a glob to a regular expression over "/"-separated paths: *, **, ?, {a,b} and [abc] work. */
export function globToRegExp(glob: string): RegExp {
  return new RegExp(`^${globSource(glob)}$`);
}

function globSource(glob: string): string {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      const dirs = glob[i + 2] === "/"; // "**/" is zero or more whole directories
      source += dirs ? "(?:.*/)?" : ".*";
      i += dirs ? 2 : 1;
    } else if (c === "*") {
      source += "[^/]*";
    } else if (c === "?") {
      source += "[^/]";
    } else if (c === "{" && glob.indexOf("}", i) !== -1) {
      const end = glob.indexOf("}", i);
      source += `(?:${glob.slice(i + 1, end).split(",").map(globSource).join("|")})`;
      i = end;
    } else if (c === "[" && glob.indexOf("]", i) !== -1) {
      const end = glob.indexOf("]", i);
      source += `[${glob.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
      i = end;
    } else {
      source += c.replace(/[.+^$()|[\]{}\\]/g, "\\$&");
    }
  }
  return source;
}
