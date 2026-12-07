// Open-ended Pareto Archive for `bench/evolve.ts` (DGM / GEPA-inspired).
// Instead of branching strictly from HEAD with a single scalar accept/reject bit, maintains a branching
// lineage of archived candidates, tracks the (passRate ↑, costPerTask ↓) Pareto frontier and per-task
// specialists, and selects parent branches by performance × novelty (1 / (1 + children)) × Pareto/specialist bonus.

import type { Attempt } from "./evolve-referee.ts";
import { passRates } from "./evolve-referee.ts";

export interface ArchiveNode {
  /** "baseline" or candidate branch name (e.g. "evolve2/3"). */
  id: string;
  /** Git ref to branch from (commit hash or live branch). */
  ref: string;
  /** Parent archive node id, if branched from another node. */
  parent?: string;
  /** Mean per-task pass rate in [0, 1]. */
  passRate: number;
  /** Mean USD cost per attempt (positive finite number). */
  costPerTask: number;
  /** Per-task pass rates, used for GEPA-style specialist coverage. */
  taskRates: Record<string, number>;
  /** How many candidates have already branched from this node (novelty penalty). */
  children: number;
  /** Whether this node passed the referee (or is the root baseline). */
  accepted: boolean;
  subject?: string;
}

export interface ParentScore {
  node: ArchiveNode;
  weight: number;
  probability: number;
  inPareto: boolean;
  specialistTasks: string[];
}

const EPS = 1e-9;

/** Returns true when `a` dominates `b` on (maximize passRate, minimize costPerTask). */
export function dominates(a: Pick<ArchiveNode, "passRate" | "costPerTask">, b: Pick<ArchiveNode, "passRate" | "costPerTask">): boolean {
  const noWorse = a.passRate >= b.passRate - EPS && a.costPerTask <= b.costPerTask + EPS;
  const strictlyBetter = a.passRate > b.passRate + EPS || a.costPerTask < b.costPerTask - EPS;
  return noWorse && strictlyBetter;
}

export interface ArchiveFilterOptions {
  /** Include non-accepted candidates that have valid scored task attempts (DGM/GEPA stepping stones). */
  includeSteppingStones?: boolean;
}

function eligibleNodes(nodes: ArchiveNode[], { includeSteppingStones = false }: ArchiveFilterOptions = {}): ArchiveNode[] {
  return nodes.filter((node) => node.accepted || (includeSteppingStones && Object.keys(node.taskRates).length > 0));
}

/** Non-dominated Pareto frontier over (maximize passRate, minimize costPerTask), sorted best passRate first. */
export function paretoFront(nodes: ArchiveNode[], options: ArchiveFilterOptions = {}): ArchiveNode[] {
  const eligible = eligibleNodes(nodes, options);
  return eligible
    .filter((candidate) => !eligible.some((other) => other.id !== candidate.id && dominates(other, candidate)))
    .sort((a, b) => b.passRate - a.passRate || a.costPerTask - b.costPerTask || a.id.localeCompare(b.id));
}

/**
 * GEPA-style per-task specialists: for each task observed across eligible nodes, returns the node ids
 * that achieve the highest pass rate (> 0) on that task.
 */
export function taskSpecialists(nodes: ArchiveNode[], options: ArchiveFilterOptions = {}): Map<string, string[]> {
  const eligible = eligibleNodes(nodes, options);
  const tasks = new Set<string>();
  for (const node of eligible) for (const task of Object.keys(node.taskRates)) tasks.add(task);
  const out = new Map<string, string[]>();
  for (const task of [...tasks].sort()) {
    let best = 0;
    for (const node of eligible) best = Math.max(best, node.taskRates[task] ?? 0);
    if (best <= EPS) continue;
    const winners = eligible
      .filter((node) => Math.abs((node.taskRates[task] ?? 0) - best) <= EPS)
      .map((node) => node.id)
      .sort();
    out.set(task, winners);
  }
  return out;
}

/**
 * Computes DGM + GEPA parent selection weights over eligible archive nodes:
 *   weight = sigmoid(steepness * (passRate - meanPassRate)) * (1 / (1 + children)) * paretoBonus * specialistBonus
 * Rewards strong performance, penalizes over-explored parents, and preserves Pareto/per-task diversity.
 */
export function parentScores(
  nodes: ArchiveNode[],
  { steepness = 8, includeSteppingStones = false }: { steepness?: number; includeSteppingStones?: boolean } = {},
): ParentScore[] {
  const filter = { includeSteppingStones };
  const eligible = eligibleNodes(nodes, filter);
  if (!eligible.length) return [];
  const frontIds = new Set(paretoFront(eligible, filter).map((node) => node.id));
  const specialists = taskSpecialists(eligible, filter);
  const meanPass = eligible.reduce((sum, node) => sum + node.passRate, 0) / eligible.length;

  const raw = eligible.map((node) => {
    const perf = 1 / (1 + Math.exp(-steepness * (node.passRate - meanPass)));
    const novelty = 1 / (1 + Math.max(0, node.children));
    const inPareto = frontIds.has(node.id);
    const specialistTasks = [...specialists.entries()].filter(([, ids]) => ids.includes(node.id)).map(([task]) => task);
    const paretoBonus = inPareto ? 1.5 : 1.0;
    const specialistBonus = 1 + 0.25 * specialistTasks.length;
    return { node, weight: perf * novelty * paretoBonus * specialistBonus, inPareto, specialistTasks };
  });

  const total = raw.reduce((sum, item) => sum + item.weight, 0);
  return raw
    .map((item) => ({ ...item, probability: total > 0 ? item.weight / total : 1 / raw.length }))
    .sort((a, b) => b.weight - a.weight || a.node.id.localeCompare(b.node.id));
}

/**
 * Selects the next parent node from the archive. With `deterministic: true`, picks the highest-weight node;
 * otherwise performs seeded weighted sampling over `parentScores`.
 */
export function selectParent(
  nodes: ArchiveNode[],
  {
    seed = 1,
    deterministic = false,
    steepness = 8,
    includeSteppingStones = false,
  }: { seed?: number; deterministic?: boolean; steepness?: number; includeSteppingStones?: boolean } = {},
): ParentScore | undefined {
  const scored = parentScores(nodes, { steepness, includeSteppingStones });
  if (!scored.length) return undefined;
  if (deterministic) return scored[0];
  let state = Math.abs(Math.floor(seed)) || 1;
  const draw = ((state = (state * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  let cumulative = 0;
  for (const entry of scored) {
    cumulative += entry.probability;
    if (draw <= cumulative) return entry;
  }
  return scored.at(-1);
}

/** Helper: summarize an attempt list into { passRate, costPerTask, taskRates }. */
export function summarizeAttempts(attempts: Attempt[]): { passRate: number; costPerTask: number; taskRates: Record<string, number> } {
  const rates = passRates(attempts);
  const taskRates = Object.fromEntries([...rates.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const vals = Object.values(taskRates);
  const passRate = vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : 0;
  const costs = attempts.flatMap((a) => (a.cost == null ? [] : [a.cost]));
  const costPerTask = costs.length ? costs.reduce((s, v) => s + v, 0) / costs.length : 0;
  return { passRate, costPerTask, taskRates };
}
