import fs from "node:fs";
import path from "node:path";
import { loadMeta, sessionPaths } from "./session.js";

/**
 * Sub-agents are plain `freehold -p` runs started from a session's shell.
 * The parent passes its identity down through the environment; the child
 * records it, reports its spend back, and refuses to start past the depth or
 * budget limits. No dedicated tool: the shell is still the only interface.
 */
export const ENV_PARENT = "FREEHOLD_PARENT_SESSION";
export const ENV_DEPTH = "FREEHOLD_DEPTH";
/** Informational: the least any ancestor had left when this command started. */
export const ENV_BUDGET = "FREEHOLD_BUDGET_USD";
/** Every capped ancestor as `session:limit,...`; each limit covers that session's whole tree. */
export const ENV_BUDGETS = "FREEHOLD_BUDGETS";
/** The parent's process id, so a sub-agent can stop when its parent is gone. */
export const ENV_PARENT_PID = "FREEHOLD_PARENT_PID";

/** A max_cost_usd that covers `session` plus all its descendants. */
export interface Budget {
  session: string;
  limitUsd: number;
}

export interface Lineage {
  parent: string | null;
  depth: number;
  /** What was left of the tightest ancestor budget when this child started; null = no limit. */
  budgetUsd: number | null;
  /** Ancestors' budgets, checked live before every step. */
  budgets: Budget[];
  parentPid: number | null;
}

export function lineageFromEnv(env: NodeJS.ProcessEnv = process.env): Lineage {
  const parent = env[ENV_PARENT]?.trim() || null;
  const depth = Number.parseInt(env[ENV_DEPTH] ?? "", 10);
  const budget = Number.parseFloat(env[ENV_BUDGET] ?? "");
  const pid = Number.parseInt(env[ENV_PARENT_PID] ?? "", 10);
  const budgets: Budget[] = [];
  for (const part of ((parent && env[ENV_BUDGETS]) || "").split(",")) {
    const i = part.lastIndexOf(":");
    const limitUsd = Number.parseFloat(part.slice(i + 1));
    if (i > 0 && Number.isFinite(limitUsd)) budgets.push({ session: part.slice(0, i).trim(), limitUsd });
  }
  return {
    parent,
    depth: parent ? (Number.isFinite(depth) && depth > 0 ? depth : 1) : 0,
    budgetUsd: parent && Number.isFinite(budget) ? budget : null,
    budgets,
    parentPid: parent && pid > 0 ? pid : null,
  };
}

/**
 * Environment for commands a session runs, so any `freehold` they start knows
 * its parent and is bound by every budget above it (the session's own included).
 */
export function childEnv(
  sessionId: string,
  depth: number,
  budgets: Budget[] = [],
  pid: number = process.pid,
): Record<string, string> {
  const env: Record<string, string> = { [ENV_PARENT]: sessionId, [ENV_DEPTH]: String(depth + 1), [ENV_PARENT_PID]: String(pid) };
  if (budgets.length) {
    env[ENV_BUDGETS] = budgets.map((b) => `${b.session}:${b.limitUsd}`).join(",");
    env[ENV_BUDGET] = Math.max(0, Math.min(...budgets.map(remaining))).toFixed(6);
  }
  return env;
}

/** What is left of a budget right now (negative once overspent). */
export function remaining(b: Budget): number {
  return b.limitUsd - treeCost(b.session);
}

/** The first budget that is used up, if any. */
export function exhausted(budgets: Budget[]): Budget | null {
  return budgets.find((b) => remaining(b) <= 0) ?? null;
}

/** Whether a process is still running (EPERM means it is, just not ours). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function childrenDir(sessionId: string): string {
  return path.join(sessionPaths(sessionId).dir, "children");
}

/**
 * A child writes its own spend (not its children's: they report to it) into
 * the parent's session folder after every step, one file per child, written
 * to a temp file and renamed so readers never see half a report. Totals are
 * summed down the tree on read, so each step counts exactly once even when an
 * intermediate agent is killed while its sub-agents still run.
 */
export function reportToParent(parentId: string, childId: string, info: { ownUsd: number; agent?: string; done?: boolean }): void {
  try {
    const dir = childrenDir(parentId);
    if (!fs.existsSync(path.dirname(dir))) return; // parent session is gone
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${childId}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ id: childId, ...info, updated: new Date().toISOString() }) + "\n");
    fs.renameSync(tmp, file);
  } catch {
    // best effort: a failed report must not break the child's run
  }
}

export interface ChildReport {
  id: string;
  /** The child's own spend. */
  ownUsd?: number;
  /** Older reports: the child's total, its sub-agents included. */
  costUsd?: number;
  agent?: string;
  done?: boolean;
}

export function childReports(sessionId: string): ChildReport[] {
  let names: string[];
  try {
    names = fs.readdirSync(childrenDir(sessionId)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: ChildReport[] = [];
  for (const n of names) {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(childrenDir(sessionId), n), "utf8"));
      if (typeof r.ownUsd === "number" || typeof r.costUsd === "number") out.push(r);
    } catch {
      // a half-written file is skipped until the next read
    }
  }
  return out;
}

/** Total spend of this session's sub-agents, all the way down. */
export function childCost(sessionId: string, seen: Set<string> = new Set([sessionId])): number {
  let sum = 0;
  for (const r of childReports(sessionId)) {
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    sum += typeof r.ownUsd === "number" ? r.ownUsd + childCost(r.id, seen) : r.costUsd!;
  }
  return sum;
}

/** A session's own spend (from its meta) plus all its sub-agents'. */
export function treeCost(sessionId: string): number {
  return (loadMeta(sessionId)?.costUsd ?? 0) + childCost(sessionId);
}
