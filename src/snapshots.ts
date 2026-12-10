import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { jigHome, projectDir } from "./paths.ts";
import { isInside, realTargetSync, SAFE_GIT, withoutKeys } from "./tools/util.ts";

const MAX_PROJECT_BYTES = 200_000_000;
// The most a git command here may take: a first snapshot at the size limit takes seconds. git waits for as
// long as a named pipe is where it reads (a .gitignore, a .gitattributes), and a command can make one; jig,
// waiting on git in its own thread, ran nothing else, not even --time-limit's stop. git is stopped with
// SIGTERM, on which it removes its lock: killed, it would leave one that failed every later snapshot.
const GIT_SECONDS = 60;
// Never snapshot these, even in a project without a .gitignore.
export const EXCLUDES = [".git/", "node_modules/", ".venv/", "venv/", "__pycache__/", "dist/", "build/", "target/", ".next/", ".jig/"];
// Paths go back to git as the bytes it listed, on its standard input: a name a command picks needn't be
// valid UTF-8, and Node passes arguments as UTF-8, so a pathspec for such a name would match nothing.
const PATHSPECS_ON_STDIN = ["--pathspec-from-file=-", "--pathspec-file-nul"];
const SLASH = "/".charCodeAt(0);

export interface Restored {
  changed: string[]; // modified or deleted since the snapshot, now put back
  removed: string[]; // created since the snapshot, now deleted
}

/**
 * Snapshots of a project's files, taken before each task so /undo can put them back. They live in a
 * private git repository (~/.jig/snapshots/<project>) whose work tree is the project, so this works in
 * any directory, honors .gitignore, and never touches the project's own repository, index or stash.
 * They leave out the `hidden` paths (the settings' hiddenPaths) in the project.
 */
export class Snapshots {
  private readonly root: string;
  private readonly hidden: string[];
  private readonly gitDir: string;
  private readonly maxBytes: number;
  private readonly gitSeconds: number;
  private readonly taken: string[] = []; // commits, oldest first

  constructor(root: string, hidden: string[] = [], maxBytes = MAX_PROJECT_BYTES, gitSeconds = GIT_SECONDS) {
    this.root = root;
    this.hidden = hidden;
    this.gitDir = projectDir("snapshots", root);
    this.maxBytes = maxBytes;
    this.gitSeconds = gitSeconds;
  }

  /** Records the project's current files. Throws if the project is too big to snapshot, or hidden, or git fails. */
  take(label: string): void {
    if (this.root === homedir() || this.root === "/") throw new Error("jig doesn't snapshot your home directory or /");
    const hidden = this.hiddenPaths();
    if (!existsSync(this.gitDir)) {
      mkdirSync(this.gitDir, { recursive: true });
      // A repository with no work tree of its own: every command passes the project as its work tree.
      execFileSync("git", ["init", "-q", "--bare", this.gitDir]);
      execFileSync("git", [`--git-dir=${this.gitDir}`, "config", "core.bare", "false"]);
      // jig's own directory is inside the project when jig runs in the home directory: never snapshot it.
      const home = relative(this.root, jigHome());
      const excludes = isInside(this.root, jigHome()) && home ? [...EXCLUDES, `/${home}/`] : EXCLUDES;
      writeFileSync(join(this.gitDir, "info", "exclude"), `${excludes.join("\n")}\n`);
    }
    // The index can hold nested repositories as gitlinks (older versions of jig stored them, and git add
    // stores one a command makes during a snapshot): drop them, so they are listed and left out as new ones are.
    // And the hidden paths, which older versions stored too, or the settings didn't hide when they were taken.
    const { tracked, gitlinks } = this.index();
    const dropped = [...gitlinks, ...tracked.filter((path) => within(hidden, path))];
    if (dropped.length) this.run(["update-index", "-z", "--force-remove", "--stdin"], nul(dropped));
    const { created, nested } = this.others(hidden);
    // Before every snapshot, not just the first: a project can grow past the limit later (a dataset, say).
    this.checkSize([...tracked.filter((path) => !within(hidden, path)), ...created]);
    this.run(["add", "--all", ...PATHSPECS_ON_STDIN], allBut([...nested, ...hidden]));
    this.git("-c", "user.name=jig", "-c", "user.email=jig@localhost", "commit", "-q", "--allow-empty", "--no-verify", "-m", label);
    this.taken.push(this.git("rev-parse", "HEAD").trim());
  }

  get count(): number {
    return this.taken.length;
  }

  /**
   * Puts the project's files back the way they were in the latest snapshot and forgets it, so the next
   * call goes one task further back. Returns undefined when there is no snapshot left. Throws if git fails
   * (a lock another git left, say), and keeps the snapshot so that the next call can try again.
   */
  undo(): Restored | undefined {
    const snapshot = this.taken.at(-1);
    if (!snapshot) return undefined;
    // Compare with this snapshot's files: an earlier /undo left the index at the later one it went back to.
    // --reset keeps what git knows of the files that match, so it needn't read them all again, and doesn't
    // mind files edited since.
    this.git("read-tree", "--reset", snapshot);
    const { tracked, created } = this.changes(snapshot);
    for (const path of created) removeFile(this.root, path);
    if (tracked.length) this.run(["checkout", snapshot, ...PATHSPECS_ON_STDIN], allBut(this.index().gitlinks));
    this.taken.pop();
    return { changed: tracked, removed: created.map(String) };
  }

  /** The files changed, created or deleted since the latest snapshot, relative to the project; undefined without one. */
  changed(): string[] | undefined {
    const snapshot = this.taken.at(-1);
    if (!snapshot) return undefined;
    const { tracked, created } = this.changes(snapshot);
    return [...new Set([...tracked, ...created.map(String)])].sort();
  }

  /**
   * The regular files the latest snapshot holds, relative to the project, each with the object that holds
   * its bytes and that object's size, for --keep-inputs (see inputs.ts): not its symlinks, nor the nested
   * repositories it can hold as gitlinks. Undefined without one.
   */
  files(): { path: Buffer; object: string; size: number }[] | undefined {
    const snapshot = this.taken.at(-1);
    if (!snapshot) return undefined;
    return this.list("ls-tree", "-r", "-l", "-z", "--full-tree", snapshot).flatMap((entry) => {
      // "<mode> <type> <object> <size>\t<path>", the size padded with spaces
      const tab = entry.indexOf("\t");
      const [mode, type, object, size] = entry.toString("latin1", 0, tab).split(/ +/);
      return type === "blob" && (mode === "100644" || mode === "100755") ? [{ path: entry.subarray(tab + 1), object, size: Number(size) }] : [];
    });
  }

  /**
   * Of these files, those whose attributes have git store other bytes than the file's in a way that can keep
   * its size: a clean filter, or another encoding (working-tree-encoding). git also makes line endings LF
   * (`text`, `eol`, core.autocrlf) and empties `$Id$` (`ident`), but those only take bytes out, so an object
   * of the file's size tells they didn't.
   */
  converted(paths: Buffer[]): Set<string> {
    const said = entries(this.run(["check-attr", "-z", "--stdin", "filter", "working-tree-encoding"], nul(paths)));
    const converted = new Set<string>();
    // "<path>\0<attribute>\0<value>\0" for each path and attribute
    for (let i = 0; i + 2 < said.length; i += 3) {
      if (!["unspecified", "unset"].includes(said[i + 2].toString())) converted.add(said[i].toString());
    }
    return converted;
  }

  /**
   * A file's bytes as a snapshot holds them, by the object files() gave. Unlike the other git commands here,
   * jig doesn't wait on this one in its own thread: it runs after a command (see inputs.ts), where Ctrl+C
   * and --time-limit (`signal`) must still act.
   */
  blob(object: string, signal?: AbortSignal): Promise<Buffer> {
    const options = { cwd: this.root, env: withoutKeys(), encoding: "buffer" as const, maxBuffer: 64 * 1024 * 1024, timeout: this.gitSeconds * 1000, signal };
    return new Promise((resolve, reject) => {
      execFile("git", [...this.options(), "cat-file", "blob", object], options, (err, stdout) => (err ? reject(err) : resolve(stdout)));
    });
  }

  /**
   * How the files differ from a snapshot the index holds: tracked files that differ or are gone, and the
   * files that are new, outside nested repositories. It only looks: adding the files first would copy
   * whatever the task created into the snapshots, however big, past the size check every snapshot makes.
   */
  private changes(snapshot: string): { tracked: string[]; created: Buffer[] } {
    // A snapshot can still hold a nested repository a command made while it was taken (see take), and diff
    // takes no pathspecs on its standard input: --ignore-submodules=all keeps git out of them all.
    const diff = this.list("diff", "--name-only", "--no-renames", "--ignore-submodules=all", "-z", snapshot);
    return { tracked: diff.map(String), created: this.others(this.hiddenPaths()).created };
  }

  /**
   * The hidden paths in the project, relative to it, by where they really lead, as the sandbox hides them.
   * A snapshot that held one would let commands read it back from the store. So snapshots leave them out,
   * and /undo neither puts them back nor removes them, which costs little: commands can't change them, and
   * the file tools refuse them. Worked out each time, since where a path leads can change; one that isn't
   * there is left out where it would be made.
   */
  private hiddenPaths(): Buffer[] {
    const root = realpathSync(this.root);
    return this.hidden.flatMap((path) => {
      const real = realTargetSync(path);
      if (real === undefined) return [];
      // One holding the project hides the rest of what it holds, not the project (see sandbox.ts's ownPlaces).
      if (real === root) throw new Error("the settings' hiddenPaths hide the project");
      return isInside(root, real) ? [Buffer.from(relative(root, real))] : [];
    });
  }

  /**
   * The files in the index (the latest snapshot's, or the one undo went back to), and apart from them the
   * nested repositories it holds as gitlinks. Snapshots leave nested repositories (submodules, clones, or
   * one a command made) out: to see whether one it holds changed, git runs git status in it, and that runs
   * the programs its config names, a clean filter say, outside the sandbox.
   */
  private index(): { tracked: Buffer[]; gitlinks: Buffer[] } {
    const index = { tracked: [] as Buffer[], gitlinks: [] as Buffer[] };
    for (const entry of this.list("ls-files", "--stage", "-z")) {
      // "<mode> <object> <stage>\t<path>", and a gitlink's mode is 160000
      const path = entry.subarray(entry.indexOf("\t") + 1);
      (entry.toString("latin1", 0, 7) === "160000 " ? index.gitlinks : index.tracked).push(path);
    }
    return index;
  }

  /**
   * The files that are new, and apart from them the new nested repositories, which git lists as "dir/"
   * without running anything in them. Not those in the hidden paths.
   */
  private others(hidden: Buffer[]): { created: Buffer[]; nested: Buffer[] } {
    const others = { created: [] as Buffer[], nested: [] as Buffer[] };
    for (const path of this.list("ls-files", "--others", "--exclude-standard", "-z")) {
      if (within(hidden, path)) continue;
      if (path.at(-1) === SLASH) others.nested.push(path.subarray(0, -1));
      else others.created.push(path);
    }
    return others;
  }

  /** Snapshots copy the project's files, so refuse projects that would make them huge (big data files, say). */
  private checkSize(files: Buffer[]): void {
    let bytes = 0;
    const prefix = Buffer.from(`${this.root}/`);
    // lstat, since git stores a symlink as the path it points to: a link to a big file outside the project
    // adds only that path, and a link that loops is no error.
    for (const path of files) {
      try {
        bytes += lstatSync(Buffer.concat([prefix, path]), { throwIfNoEntry: false })?.size ?? 0; // deleted since the last one
      } catch {
        // ENOTDIR: a file has replaced its directory, and lstat throws for that whatever throwIfNoEntry says
      }
    }
    if (bytes > this.maxBytes) {
      // Earlier snapshots go too: going back to one now would also undo the coming task, which has none.
      rmSync(this.gitDir, { recursive: true, force: true });
      this.taken.length = 0;
      const mb = (n: number) => `${Math.round(n / 1e6)} MB`;
      throw new Error(`the project has ${mb(bytes)} of files that aren't ignored, more than the ${mb(this.maxBytes)} jig snapshots`);
    }
  }

  /**
   * What a git command lists with -z, one entry each, as the bytes git wrote: a name needn't be valid
   * UTF-8, and decoded as UTF-8 it would no longer name the file.
   */
  private list(...args: string[]): Buffer[] {
    return entries(this.run(args));
  }

  private git(...args: string[]): string {
    return this.run(args).toString();
  }

  /** What every git command here starts with: this store's repository, the project as its work tree. */
  private options(): string[] {
    // The user's git config applies here too, but its signing and hooks are for their own commits: a
    // signer that prompts or fails would stop every snapshot, and a global post-commit hook would run on it.
    return [...SAFE_GIT, "-c", "commit.gpgsign=false", `--git-dir=${this.gitDir}`, `--work-tree=${this.root}`];
  }

  /** Runs git, with input (if any) on its standard input, and returns what it printed. */
  private run(args: string[], input?: Buffer): Buffer {
    try {
      return execFileSync("git", [...this.options(), ...args], {
        cwd: this.root,
        env: withoutKeys(),
        input,
        stdio: [input ? "pipe" : "ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
        timeout: this.gitSeconds * 1000,
      });
    } catch (err) {
      if ((err as { code?: string }).code === "ETIMEDOUT") {
        throw new Error(`git took over ${this.gitSeconds} seconds (a named pipe where it reads, a .gitignore say, has it wait forever)`);
      }
      // What git said, rather than execFileSync's "Command failed:" and the whole command line.
      const said = (err as { stderr?: Buffer }).stderr?.toString().trim();
      throw said ? new Error(said) : err;
    }
  }
}

/** The entries of what git printed with -z, a NUL after each. */
function entries(output: Buffer): Buffer[] {
  const entries: Buffer[] = [];
  let start = 0;
  for (let end = output.indexOf(0); end !== -1; end = output.indexOf(0, start)) {
    if (end > start) entries.push(output.subarray(start, end));
    start = end + 1;
  }
  return entries;
}

/** Pathspecs, for git's standard input, for the whole project but these paths and what is under them, matched literally. */
function allBut(paths: Buffer[]): Buffer {
  return nul([Buffer.from("."), ...paths.map((path) => Buffer.concat([Buffer.from(":(exclude,literal)"), path]))]);
}

/** Whether a path git listed is one of these paths or under one. */
function within(paths: Buffer[], path: Buffer): boolean {
  return paths.some((top) => path.subarray(0, top.length).equals(top) && (path.length === top.length || path[top.length] === SLASH));
}

/** Paths for git's standard input, a NUL after each (single buffer allocation). */
function nul(paths: Buffer[]): Buffer {
  let total = 0;
  for (const path of paths) total += path.length + 1;
  const out = Buffer.allocUnsafe(total);
  let offset = 0;
  for (const path of paths) {
    path.copy(out, offset);
    offset += path.length;
    out[offset++] = 0;
  }
  return out;
}

/** A path git listed, in the project, as bytes for the file system. */
function inProject(root: string, path: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${root}/`), path]);
}

/** Deletes a file, and then any directories that removing it left empty. */
function removeFile(root: string, path: Buffer): void {
  rmSync(inProject(root, path), { force: true });
  for (let end = path.lastIndexOf(SLASH); end > 0; end = path.lastIndexOf(SLASH, end - 1)) {
    try {
      rmdirSync(inProject(root, path.subarray(0, end)));
    } catch {
      return; // not empty
    }
  }
}
