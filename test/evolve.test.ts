import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "node:test";
import { failingTests, readAttemptLog, replySummary, taskWords } from "../bench/evolve-analysis.ts";
import { changedFiles, commitPatch, patchOf, workspace } from "../bench/evolve-workspace.ts";
import {
  type ArchiveNode,
  dominates,
  formatCrossoverBrief,
  paretoFront,
  parentScores,
  selectCrossoverPair,
  selectParent,
  summarizeAttempts,
  taskSpecialists,
} from "../bench/evolve-archive.ts";
import { type Attempt, compare, forbiddenFiles, judgeHeldOut, judgeTrain, leakedWords, passRates, simulateReferee, split } from "../bench/evolve-referee.ts";
import { attemptsOf, nextStart, noVerdict, refusedByApi, runOrder, skipList, terminalBenchVerdict } from "../bench/evolve-terminal-bench.ts";
import { removeTempDirs, tempDir } from "./temp-dirs.ts";

afterEach(removeTempDirs);

/** Attempts with the given passes out of three per task, each costing `cost`. */
function runOf(passes: Record<string, number>, cost = 0.01): Attempt[] {
  return Object.entries(passes).flatMap(([task, passed]) => [0, 1, 2].map((i) => ({ task, passed: i < passed, cost })));
}

const FIVE = { a: 3, b: 3, c: 3, d: 3, e: 3 };

describe("the evolve referee", () => {
  it("lets a candidate change only jig's code and skills", () => {
    assert.deepEqual(forbiddenFiles(["src/prompt.ts", "skills/x/SKILL.md", "src/tools/bash.ts"]), []);
    assert.deepEqual(forbiddenFiles(["src/prompt.ts", "bench/evolve-referee.ts", "test/agent.test.ts", "package.json", "bench/evolve/tasks/a/tests/test_hidden.py"]), [
      "bench/evolve-referee.ts",
      "test/agent.test.ts",
      "package.json",
      "bench/evolve/tasks/a/tests/test_hidden.py",
    ]);
  });

  it("finds task words a change adds, but not ones it removes or short ones", () => {
    const diff = ["--- a/src/prompt.ts", "+++ b/src/prompt.ts", "-old line naming parse_duration", "+- Check Money-Format rules and edge cases.", "+- Read the spec (SPEC) again."].join("\n");
    assert.deepEqual(leakedWords(diff, ["parse_duration", "money-format", "spec", "cron-next"]), ["money-format"]);
    assert.deepEqual(leakedWords("+formatting money is hard", ["money-format", "format_money"]), []);
  });

  it("compares runs task by task", () => {
    const same = compare(runOf(FIVE), runOf(FIVE));
    assert.equal(same.difference, 0);
    assert.equal(same.ahead, 0);
    assert.equal(same.costRatio, 1);
    const better = compare(runOf(FIVE, 0.008), runOf({ ...FIVE, a: 1, b: 1 }));
    assert.equal(better.tasks, 5);
    assert.ok(Math.abs(better.difference - 4 / 15) < 1e-9);
    assert.ok(better.low >= 0 && better.high > better.difference);
    assert.ok(Math.abs(better.costRatio! - 0.8) < 1e-9);
    assert.deepEqual(compare(runOf(FIVE), runOf({ ...FIVE, a: 2 }), 2000, 7), compare(runOf(FIVE), runOf({ ...FIVE, a: 2 }), 2000, 7), "seeded");
    assert.equal(compare(runOf({ a: 3, z: 0 }), runOf({ a: 2 })).tasks, 1, "only tasks both runs attempted");
  });

  it("counts the noise of each task's three attempts, not only which tasks were drawn", () => {
    // One lucky attempt on one task of five is no evidence, and neither is fixing one task outright.
    assert.equal(judgeTrain(compare(runOf(FIVE), runOf({ ...FIVE, a: 2 }))).stage, "rejected");
    assert.equal(judgeTrain(compare(runOf(FIVE), runOf({ ...FIVE, a: 0 }))).stage, "rejected");
    assert.equal(judgeTrain(compare(runOf(FIVE), runOf({ ...FIVE, a: 1, b: 1 }))).stage, "train");
  });

  it("passes a candidate that solves as many for clearly less, but not one that solves fewer", () => {
    assert.match(judgeTrain(compare(runOf(FIVE, 0.008), runOf(FIVE, 0.01))).reason, /as many training tasks for 20% less/);
    assert.equal(judgeTrain(compare(runOf(FIVE, 0.009), runOf(FIVE, 0.01))).stage, "rejected", "10% isn't clearly less");
    assert.equal(judgeTrain(compare(runOf({ ...FIVE, a: 2 }, 0.005), runOf(FIVE, 0.01))).stage, "rejected");
    assert.equal(judgeHeldOut(compare(runOf({ ...FIVE, a: 2 }, 0.005), runOf(FIVE, 0.01))).stage, "rejected");
    assert.equal(judgeHeldOut(compare(runOf(FIVE, 0.008), runOf(FIVE, 0.01))).stage, "accepted");
    assert.equal(judgeHeldOut(compare(runOf(FIVE), runOf(FIVE))).stage, "rejected");
  });

  it("asks as much of the held-out tasks as of the training ones", () => {
    // One more attempt in fifteen was enough until a second run of the baseline, unchanged, did it.
    assert.equal(judgeHeldOut(compare(runOf(FIVE), runOf({ ...FIVE, c: 2 }))).stage, "rejected");
    assert.match(judgeHeldOut(compare(runOf(FIVE), runOf({ ...FIVE, a: 1, b: 1 }))).reason, /^solved more held-out tasks too \(\+27 points, ahead in 9\d% of resamples\)$/);
  });

  it("treats differences of thirds that cancel out as no difference", () => {
    // (0 - 0) + (0 - 1/3) + (1 - 2/3) comes to 1.9e-17, which isn't solving more.
    const mixed = compare(runOf({ a: 0, b: 0, c: 3 }), runOf({ a: 0, b: 1, c: 2 }));
    assert.ok(mixed.difference > 0 && mixed.difference < 1e-12);
    assert.equal(judgeHeldOut(mixed).stage, "rejected");
  });

  it("splits tasks the same way every time, with hard tasks on both sides", () => {
    const tasks = ["t1", "t2", "t3", "t4", "t5", "t6", "t7", "t8"];
    const rates = new Map(tasks.map((task) => [task, task === "t3" || task === "t6" ? 1 / 3 : 1]));
    const { train, heldOut } = split(tasks, rates, 14);
    assert.deepEqual(split(tasks, rates, 14), { train, heldOut });
    assert.equal(train.length, 4);
    assert.deepEqual([...train, ...heldOut].sort(), tasks);
    assert.equal(train.filter((task) => rates.get(task)! < 1).length, 1);
    assert.notDeepEqual(split(tasks, rates, 15).train, train, "another seed, another split (for these tasks)");
  });

  it("rarely accepts a change that does nothing, and often one that is much cheaper", () => {
    const baseline = runOf({ a: 3, b: 2, c: 3, d: 3, e: 3, f: 3, g: 3, h: 2, i: 3, j: 3 }).map((attempt, i) => ({ ...attempt, cost: 0.01 + (i % 3) * 0.002 }));
    const train = ["a", "b", "c", "d", "e"];
    const heldOut = ["f", "g", "h", "i", "j"];
    const nothing = simulateReferee(baseline, train, heldOut, { trials: 300 });
    const cheaper = simulateReferee(baseline, train, heldOut, { costScale: 0.7, trials: 300 });
    assert.ok(nothing < 0.02 && cheaper > 0.4, `${nothing}, ${cheaper}`);
    // Seeded: the same baseline gives the same estimate.
    assert.equal(simulateReferee(baseline, train, heldOut, { costScale: 0.7, trials: 300 }), cheaper);
  });

  it("accepts a change that fixes failures more often the more it fixes", () => {
    const halfway = runOf({ a: 1, b: 2, c: 1, d: 2, e: 1, f: 2, g: 1, h: 2, i: 1, j: 2 });
    const train = ["a", "b", "c", "d", "e"];
    const heldOut = ["f", "g", "h", "i", "j"];
    const rates = [0, 1 / 3, 2 / 3].map((fixShare) => simulateReferee(halfway, train, heldOut, { fixShare, trials: 300 }));
    assert.ok(rates[0] < 0.05 && rates[0] < rates[1] && rates[1] < rates[2], rates.join(", "));
  });

  it("counts the luck of the baseline runs candidates meet, and gains from pooling more of them", () => {
    const halfway = [...runOf({ a: 1, b: 2, c: 1, d: 2, e: 1, f: 2, g: 1, h: 2, i: 1, j: 2 }), ...runOf({ a: 2, b: 1, c: 2, d: 1, e: 2, f: 1, g: 2, h: 1, i: 2, j: 1 })];
    const train = ["a", "b", "c", "d", "e"];
    const heldOut = ["f", "g", "h", "i", "j"];
    const drawn = simulateReferee(halfway, train, heldOut, { trials: 300 });
    // Held fixed: a run that failed its training tasks more than they deserve lets a change that does
    // nothing through more often, and a lucky one less.
    const unlucky = simulateReferee(halfway, train, heldOut, { trials: 300, against: runOf({ a: 0, b: 1, c: 0, d: 1, e: 0, f: 2, g: 1, h: 2, i: 1, j: 2 }) });
    const lucky = simulateReferee(halfway, train, heldOut, { trials: 300, against: runOf({ a: 3, b: 3, c: 2, d: 3, e: 2, f: 2, g: 2, h: 2, i: 2, j: 2 }) });
    assert.ok(lucky < drawn && drawn * 3 < unlucky, `${lucky}, ${drawn}, ${unlucky}`);
    // A baseline of more attempts finds a real gain more often.
    const fixes = [3, 12].map((baselineAttempts) => simulateReferee(halfway, train, heldOut, { trials: 300, fixShare: 1 / 3, baselineAttempts }));
    assert.ok(fixes[1] > fixes[0] + 0.05, fixes.join(", "));
  });

  it("gives each task its share of passed attempts", () => {
    assert.deepEqual(passRates(runOf({ a: 3, b: 1 })), new Map([["a", 1], ["b", 1 / 3]]));
  });
});

describe("reading attempts", () => {
  const log = `
$ jig: Implement parse in config.py so that it follows SPEC.md.

I'll read the spec first.
● read_file SPEC.md
  ⎿ read_file SPEC.md
       1	# parse
● bash python -m unittest -q
  OK
Implemented every rule.

Verification: the visible tests pass.
9 steps · 0 tool errors · 31.2k tokens · $0.0120

--- changes ---
 M config.py
+def parse(text):

--- check ---
FAIL: test_negative (bench_tests.test_hidden.Test.test_negative)
Traceback (most recent call last):
AssertionError: '($5.00)' != '-$5.00'
Ran 4 tests in 0.001s
FAILED (failures=1)

--- FAILED ---
`;

  it("finds the failed hidden tests, the tool calls and the agent's last words", () => {
    const attempt = readAttemptLog(log);
    assert.deepEqual(attempt.failures, ["FAIL: test_negative (bench_tests.test_hidden.Test.test_negative)", "AssertionError: '($5.00)' != '-$5.00'"]);
    assert.deepEqual(attempt.toolCalls, ["read_file SPEC.md", "bash python -m unittest -q"]);
    assert.match(attempt.finalMessage, /Implemented every rule\.\n\nVerification: the visible tests pass\.$/);
    assert.doesNotMatch(attempt.finalMessage, /steps ·/);
  });

  it("reads a transcript without the benchmark's sections, as jig prints it", () => {
    const attempt = readAttemptLog("● edit_file src/prompt.ts\nI shortened the prompt.\n3 steps · 0 tool errors · $0.0100\n");
    assert.deepEqual(attempt.toolCalls, ["edit_file src/prompt.ts"]);
    assert.deepEqual(attempt.failures, []);
    assert.match(attempt.finalMessage, /I shortened the prompt\.$/);
  });

  it("collects the words that would tie a change to the tasks", async () => {
    const tasks = await tempDir("jig-evolve-words-");
    await mkdir(join(tasks, "retry-limit", "repo", "pkg"), { recursive: true });
    await writeFile(join(tasks, "retry-limit", "task.json"), JSON.stringify({ instruction: "Add a --max-retries flag, also read from APP_MAX_RETRIES." }));
    await writeFile(join(tasks, "retry-limit", "repo", "pkg", "client.py"), "def load_settings(path):\n    pass\n\ndef run():\n    pass\n");
    await writeFile(join(tasks, "retry-limit", "repo", "pkg", "__init__.py"), "");
    await writeFile(join(tasks, "retry-limit", "repo", "SPEC.md"), "def not_python(x):\n");
    await writeFile(join(tasks, "retry-limit", "repo", ".env.example"), "");
    await mkdir(join(tasks, "not-a-task"));
    assert.deepEqual(taskWords(tasks), ["--max-retries", "APP_MAX_RETRIES", "SPEC.md", "client.py", "load_settings", "retry-limit"]);
  });
});

describe("a candidate's workspace", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();

  async function repository(): Promise<string> {
    const root = await tempDir("jig-evolve-repo-");
    for (const [file, text] of Object.entries({
      "src/prompt.ts": "export const PROMPT = 1;\n",
      "bench/run.ts": "// the runner\n",
      "bench/evolve/tasks/a/tests/test_hidden.py": "assert True\n",
      "bench/tasks/b/solution/fix.py": "pass\n",
      "eval/report.py": "pass\n",
      "test/a.test.ts": "// a test\n",
    })) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), text);
    }
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "first");
    git(root, "commit", "-q", "--allow-empty", "-m", "second");
    return root;
  }

  it("leaves out the benchmarks and the evaluation, and the history that holds them", async () => {
    const root = await repository();
    const tree = workspace(root, "HEAD");
    try {
      assert.ok(existsSync(join(tree, "src/prompt.ts")) && existsSync(join(tree, "bench/run.ts")) && existsSync(join(tree, "test/a.test.ts")));
      assert.ok(!existsSync(join(tree, "bench/evolve")) && !existsSync(join(tree, "bench/tasks")) && !existsSync(join(tree, "eval")));
      assert.equal(git(tree, "rev-list", "--all", "--count"), "1");
      assert.equal(git(tree, "log", "--all", "--format=%B").includes("second"), false);
      assert.deepEqual(changedFiles(tree), []);
    } finally {
      await rm(dirname(tree), { recursive: true, force: true }); // as bench/evolve.ts removes a candidate's
    }
  });

  it("brings the change back as a branch, leaving the checkout as it was", async () => {
    const root = await repository();
    await writeFile(join(root, "test/a.test.ts"), "// edited in the checkout, not committed\n");
    const tree = workspace(root, "HEAD");
    try {
      await writeFile(join(tree, "src/prompt.ts"), "export const PROMPT = 2;\n");
      await writeFile(join(tree, "src/new.ts"), "export {};\n");
      assert.deepEqual(changedFiles(tree).sort(), ["src/new.ts", "src/prompt.ts"]);
      commitPatch(root, "evolve/1", "HEAD", patchOf(tree), ["evolve 1: a change", "Why it helps."]);
      assert.deepEqual(git(root, "diff", "--name-only", "HEAD", "evolve/1").split("\n"), ["src/new.ts", "src/prompt.ts"]);
      assert.equal(git(root, "show", "evolve/1:src/prompt.ts"), "export const PROMPT = 2;");
      assert.equal(git(root, "log", "-1", "--format=%s%n%b", "evolve/1"), "evolve 1: a change\nWhy it helps.");
      assert.equal(git(root, "branch", "--show-current"), "main");
      assert.equal(git(root, "status", "--porcelain"), "M test/a.test.ts");
      assert.equal(readFileSync(join(root, "src/prompt.ts"), "utf8"), "export const PROMPT = 1;\n");
    } finally {
      await rm(dirname(tree), { recursive: true, force: true });
    }
  });

  it("reads the summary line and paragraph of the reply", () => {
    const reply = (text: string) => `● edit_file src/prompt.ts\n${text}\n12 steps · 0 tool errors · $0.0300\n`;
    assert.deepEqual(replySummary(reply("Done.\n\n**Summary:** Check every stated rule\n\nI added a sentence. It helps.")), { subject: "Check every stated rule", description: "I added a sentence. It helps." });
    assert.deepEqual(replySummary(reply("Summary: Shorter prompt\nI cut two lines.")), { subject: "Shorter prompt", description: "I cut two lines." });
    assert.deepEqual(replySummary(reply("Some notes.\n\nI changed the loop. It now stops sooner.")), { subject: "I changed the loop.", description: "I changed the loop. It now stops sooner." });
    const drafted = 'Final reply needs a "Summary:" line.\nSummary: "Skip the survey" (3 words? let me count)\n\nSummary: Skip the survey\n\nI changed the prompt.';
    assert.deepEqual(replySummary(reply(drafted)), { subject: "Skip the survey", description: "I changed the prompt." });
    const cutOff = "● edit_file src/cli.ts\nLet me rename.\nStopped after 60 steps (raise the limit with --max-steps).\n60 steps · 0 tool errors · $0.3000\n";
    assert.equal(replySummary(cutOff).subject, "(no summary: stopped after 60 steps)");
  });

  it("lists the failed tests of a run", () => {
    const output = "▶ sandbox\n  ✖ keeps commands off the network (55.8ms)\n✖ sandbox (180.9ms)\nℹ fail 2\n\n✖ failing tests:\n\ntest at test/safety.test.ts:48:3\n✖ keeps commands off the network (55.8ms)\n  Error: denied\n\ntest at test/headless.test.ts:90:3\n✖ reads the task from stdin when it is - (319.7ms)\n";
    assert.deepEqual(failingTests(output), ["keeps commands off the network", "reads the task from stdin when it is -"]);
    assert.deepEqual(failingTests("ℹ pass 3\nℹ fail 0\n"), []);
  });
});

describe("the Terminal-Bench check", () => {
  it("turns a candidate down only when it is behind in 80% of resamples", () => {
    const tasks = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`t${i}`, i < 16 ? 3 : 1]));
    const baseline = runOf(tasks);
    const worse = runOf({ ...tasks, t0: 0, t1: 0, t2: 1, t3: 1, t4: 1 });
    const better = runOf({ ...tasks, t16: 3, t17: 2 });
    assert.equal(terminalBenchVerdict(worse, baseline).rejected, true);
    assert.equal(terminalBenchVerdict(baseline, baseline).rejected, false);
    assert.equal(terminalBenchVerdict(better, baseline).rejected, false);
    assert.equal(terminalBenchVerdict(runOf({ ...tasks, t0: 2 }), baseline).rejected, false, "one attempt lost is noise");
  });

  it("gives milestone 17's verdict on milestone 17's runs", () => {
    const load = (name: string) => attemptsOf(JSON.parse(readFileSync(join(import.meta.dirname, "..", "eval", "results", `${name}.json`), "utf8")).trials);
    const verdict = terminalBenchVerdict(load("tb-c1"), load("tb-m16"));
    assert.equal(verdict.rejected, true);
    assert.match(verdict.reason, /-15 points/);
  });

  it("counts a look-up of the benchmark's answers as a failure", () => {
    assert.deepEqual(
      attemptsOf([{ task: "a", passed: true, looked_up: true, input: 1_000_000, cached: 0, output: 0 }, { task: "b", passed: true }]),
      [{ task: "a", passed: false, cost: 0.3 }, { task: "b", passed: true, cost: null }],
    );
  });

  it("leaves out a trial the verifier couldn't grade, as eval/report.py marks it", () => {
    // Milestone 30's pytorch-model-recovery: the baseline's verifier ran out of disk, the candidate's passed.
    const baseline = attemptsOf([
      { task: "a", passed: true, unscorable: null },
      { task: "torch", passed: false, unscorable: "its verifier ran out of disk" },
      { task: "corpus", passed: false, unscorable: "skipped (its download of its tests is refused here)" },
    ]);
    const candidate = attemptsOf([{ task: "a", passed: true }, { task: "torch", passed: true }]);
    assert.deepEqual(baseline, [{ task: "a", passed: true, cost: null }]);
    assert.equal(terminalBenchVerdict(candidate, baseline).comparison.tasks, 1, "paired on the task both could be graded on");
  });

  it("gives no verdict when the verifier couldn't grade a task on one side, unless the machine skips it", () => {
    const baseline = [
      { task: "a", passed: true },
      { task: "b", passed: true },
      { task: "torch", passed: false, unscorable: "its verifier ran out of disk" },
    ];
    const candidate = [
      { task: "a", passed: true },
      { task: "b", passed: false },
      { task: "torch", passed: true },
    ];
    assert.equal(noVerdict(candidate, baseline, new Set()), "the verifier couldn't grade a trial of torch, so the comparison would leave it out");
    assert.equal(noVerdict(candidate, baseline, skipList("torch  # torch doesn't fit the verifier's disk here\n")), null);
    // Every trial ungraded: compared over no task, the candidate came out "no worse".
    const ungraded = candidate.map((trial) => ({ ...trial, passed: false, unscorable: "its verifier ran out of disk" }));
    assert.equal(terminalBenchVerdict(attemptsOf(ungraded), attemptsOf(baseline)).rejected, false);
    assert.equal(noVerdict(ungraded, baseline, new Set()), "the verifier couldn't grade 4 trials of a, b, torch, so the comparison would leave them out");
    assert.equal(noVerdict(ungraded, baseline, new Set(["a", "b", "torch"])), "no task was graded on both sides");
  });

  it("gives no verdict when the verifier couldn't grade one of a task's trials, though the other was graded", () => {
    // The candidate filled the disk on its first try at five of ten tasks, and passed everything else.
    const tasks = Array.from({ length: 10 }, (_, i) => `t${i}`);
    const baseline = tasks.flatMap((task) => [{ task, passed: true }, { task, passed: true }]);
    const candidate = tasks.flatMap((task, i) => [
      i < 5 ? { task, passed: false, unscorable: "its verifier ran out of disk" } : { task, passed: true },
      { task, passed: true },
    ]);
    // Scored on the trials left, it is "no worse"; counted as failures, those five sink it.
    assert.equal(terminalBenchVerdict(attemptsOf(candidate), attemptsOf(baseline)).rejected, false);
    assert.equal(terminalBenchVerdict(attemptsOf(candidate.map((trial) => ({ ...trial, unscorable: null }))), attemptsOf(baseline)).rejected, true);
    assert.equal(noVerdict(candidate, baseline, new Set()), "the verifier couldn't grade 5 trials of t0, t1, t2, t3, t4, so the comparison would leave them out");
    assert.equal(noVerdict(baseline, candidate, new Set()), "the verifier couldn't grade 5 trials of t0, t1, t2, t3, t4, so the comparison would leave them out", "on the baseline's side too");
    assert.equal(noVerdict(candidate, baseline, new Set(["t0", "t1", "t2", "t3", "t4"])), null, "unless this machine skips those tasks");
  });

  it("reads a list of tasks to skip as eval/report.py does", () => {
    assert.deepEqual([...skipList("# tasks whose verifier can't run here\n\nfilter-js-from-html  # 403 on its corpus\nmteb-retrieve\n")], ["filter-js-from-html", "mteb-retrieve"]);
  });

  it("prices a reviewer's calls at the reviewer's prices, as eval/report.py saves them", () => {
    // 1M tokens in (half cached) and 100k out, of which the reviewer, deepseek-v4-pro, made 200k in (100k cached) and 20k out
    const trial = { model: "deepseek-flash", input: 1_000_000, cached: 500_000, output: 100_000, shares: [{ model: "deepseek-v4-pro", modelCalls: 3, usage: { input: 100_000, cacheWrite: 0, cacheRead: 100_000, output: 20_000 } }] };
    const script = `import json, sys; sys.path.insert(0, "eval"); import report; print(json.dumps(report.cost(json.loads(sys.argv[1]))))`;
    const priced = JSON.parse(execFileSync("python3", ["-c", script, JSON.stringify(trial)], { cwd: join(import.meta.dirname, ".."), encoding: "utf8" }));
    const flash = (400_000 * 0.3 + 400_000 * 0.006 + 80_000 * 1.2) / 1e6;
    const pro = (100_000 * 1.32 + 100_000 * 0.044 + 20_000 * 3.96) / 1e6;
    assert.ok(Math.abs(priced - (flash + pro)) < 1e-9, `${priced} against ${flash + pro}`);
    assert.deepEqual(attemptsOf([{ task: "a", passed: true, input: 1_000_000, cached: 0, output: 0, cost: priced }]), [{ task: "a", passed: true, cost: priced }], "the saved cost wins");
  });

  it("tells a trial the API refused from one that failed", () => {
    assert.equal(refusedByApi('API error 402: 402 {"error":{"message":"Insufficient Balance (request_id: x)"}}', "UnknownApiError"), true);
    assert.equal(refusedByApi("API error 401: invalid api key"), true);
    assert.equal(refusedByApi("… 7 more lines", "UnknownApiError"), true);
    assert.equal(refusedByApi("Done: the tests pass.", null), false);
    assert.equal(refusedByApi("Done.", "AgentTimeoutError"), false, "a time-out is the agent's own result");
  });

  it("starts a round only when it can finish outside the peak hours", () => {
    const at = (day: number, hour: number, minute = 0) => new Date(2026, 9, day, hour, minute); // Monday 12 October 2026
    assert.deepEqual(nextStart(at(12, 7), 3.5), at(12, 18), "before nine, a round would run into the morning");
    assert.deepEqual(nextStart(at(12, 12, 30), 1), at(12, 12, 30), "an hour fits in the gap at noon");
    assert.deepEqual(nextStart(at(12, 13), 3.5), at(12, 18));
    assert.deepEqual(nextStart(at(12, 23, 30), 3.5), at(12, 23, 30), "the night is free");
    assert.deepEqual(nextStart(at(16, 17), 3.5), at(16, 18), "Friday evening");
    assert.deepEqual(nextStart(at(17, 10), 3.5), at(17, 10), "Saturday");
  });

  it("alternates the sides, so that the service's changes fall on both", () => {
    assert.deepEqual(runOrder(2).map(({ side, round }) => `${side} ${round}`), ["baseline 1", "candidate 1", "candidate 2", "baseline 2"]);
  });
});

describe("DGM/GEPA open-ended Pareto archive", () => {
  const nodes: ArchiveNode[] = [
    { id: "baseline", ref: "HEAD", passRate: 0.6, costPerTask: 0.02, taskRates: { t1: 1, t2: 0.5, t3: 0.3 }, children: 4, accepted: true },
    { id: "evolve2/1", ref: "evolve2/1", parent: "baseline", passRate: 0.8, costPerTask: 0.025, taskRates: { t1: 1, t2: 1, t3: 0.4 }, children: 0, accepted: true },
    { id: "evolve2/2", ref: "evolve2/2", parent: "baseline", passRate: 0.7, costPerTask: 0.01, taskRates: { t1: 0.5, t2: 0.6, t3: 1.0 }, children: 0, accepted: true },
    { id: "evolve2/3", ref: "evolve2/3", parent: "baseline", passRate: 0.65, costPerTask: 0.03, taskRates: { t1: 0.5, t2: 0.5, t3: 0.5 }, children: 0, accepted: true },
    { id: "evolve2/4", ref: "evolve2/4", parent: "baseline", passRate: 0.95, costPerTask: 0.005, taskRates: { t1: 1, t2: 1, t3: 1 }, children: 0, accepted: false },
  ];

  it("extracts the non-dominated (passRate, cost) Pareto frontier from accepted nodes only", () => {
    assert.equal(dominates(nodes[2], nodes[0]), true, "evolve2/2 dominates baseline (higher passRate and half cost)");
    assert.equal(dominates(nodes[1], nodes[2]), false, "evolve2/1 has higher passRate but higher cost than evolve2/2");
    assert.deepEqual(
      paretoFront(nodes).map((n) => n.id),
      ["evolve2/1", "evolve2/2"],
      "keeps both high-accuracy and low-cost Pareto optima, drops dominated and rejected nodes",
    );
  });

  it("tracks GEPA per-task specialists and weights DGM performance × novelty × Pareto diversity", () => {
    const spec = taskSpecialists(nodes);
    assert.deepEqual(spec.get("t3"), ["evolve2/2"], "evolve2/2 is the unique specialist on t3");
    assert.deepEqual(spec.get("t2"), ["evolve2/1"]);
    const scores = parentScores(nodes);
    const byId = new Map(scores.map((s) => [s.node.id, s]));
    assert.ok(Math.abs(scores.reduce((acc, s) => acc + s.probability, 0) - 1) < 1e-9);
    assert.ok(byId.get("evolve2/1")!.weight > byId.get("baseline")!.weight, "unexplored Pareto front beats explored dominated baseline");
    assert.ok(byId.get("evolve2/2")!.weight > byId.get("evolve2/3")!.weight, "Pareto specialist beats dominated sibling");
    // Novelty penalty: giving evolve2/1 many children lowers its selection weight
    const crowded = nodes.map((n) => (n.id === "evolve2/1" ? { ...n, children: 8 } : n));
    const afterCrowd = new Map(parentScores(crowded).map((s) => [s.node.id, s]));
    assert.ok(afterCrowd.get("evolve2/1")!.weight < byId.get("evolve2/1")!.weight);
    // Seeded selection is reproducible
    assert.equal(selectParent(nodes, { seed: 42 })?.node.id, selectParent(nodes, { seed: 42 })?.node.id);
    assert.equal(selectParent(nodes, { deterministic: true })?.node.id, scores[0].node.id);
    const sum = summarizeAttempts(runOf({ t1: 3, t2: 1 }, 0.02));
    assert.ok(Math.abs(sum.passRate - 2 / 3) < 1e-9 && Math.abs(sum.costPerTask - 0.02) < 1e-9);
    // Stepping-stone mode includes scored non-accepted candidates while ignoring unscored broken ones
    const withBroken: ArchiveNode[] = [
      ...nodes,
      { id: "evolve2/5", ref: "evolve2/5", parent: "baseline", passRate: 0, costPerTask: 0, taskRates: {}, children: 0, accepted: false },
    ];
    assert.deepEqual(
      paretoFront(withBroken, { includeSteppingStones: true }).map((n) => n.id),
      ["evolve2/4"],
      "stepping-stone mode lets a scored non-accepted candidate enter the Pareto frontier",
    );
    assert.ok(
      !parentScores(withBroken, { includeSteppingStones: true }).some((s) => s.node.id === "evolve2/5"),
      "unscored broken candidates stay excluded even in stepping-stone mode",
    );
  });

  it("pairs complementary parents for GEPA multi-parent crossover without leaking task names (M34)", () => {
    const pair = selectCrossoverPair(nodes, { deterministic: true })!;
    assert.ok(pair, "finds a complementary pair from Pareto archive");
    assert.equal(pair.primary.node.id, "evolve2/1");
    assert.equal(pair.secondary.node.id, "evolve2/2", "picks the cheaper t3 specialist over dominated peers");
    assert.deepEqual(pair.complementaryTasks, ["t3"]);
    assert.ok(Math.abs(pair.complementarity - 0.6) < 1e-9);
    assert.ok(Math.abs(pair.costSaving - 0.6) < 1e-9);

    const brief = formatCrossoverBrief(pair, "diff --git a/src/agent.ts b/src/agent.ts\n+const ok = true;");
    assert.match(brief, /Primary branch: evolve2\/1/);
    assert.match(brief, /Complementary peer: evolve2\/2/);
    assert.match(brief, /outperforms primary on 1 task\(s\)/);
    assert.doesNotMatch(brief, /\bt3\b/, "must never inject raw task ids into candidate prompt");
    assert.match(brief, /```diff/);

    // No crossover when only one eligible node exists
    assert.equal(selectCrossoverPair([nodes[0]]), undefined);
  });
});
