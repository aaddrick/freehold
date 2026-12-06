import fs from "node:fs";
import path from "node:path";
import { sessionPaths } from "./session.js";

/**
 * Sub-agents are plain `freehold -p` runs started from a session's shell.
 * The parent passes its identity down through the environment; the child
 * records it, reports its spend back, and refuses to start past the depth or
 * budget limits. No dedicated tool: the shell is still the only interface.
 */
export const ENV_PARENT = "FREEHOLD_PARENT_SESSION";
export const ENV_DEPTH = "FREEHOLD_DEPTH";
export const ENV_BUDGET = "FREEHOLD_BUDGET_USD";

export interface Lineage {
  parent: string | null;
  depth: number;
  /** What is left of the parent's max_cost_usd when this child started; null = no limit. */
  budgetUsd: number | null;
}

export function lineageFromEnv(env: NodeJS.ProcessEnv = process.env): Lineage {
  const parent = env[ENV_PARENT]?.trim() || null;
  const depth = Number.parseInt(env[ENV_DEPTH] ?? "", 10);
  const budget = Number.parseFloat(env[ENV_BUDGET] ?? "");
  return {
    parent,
    depth: parent ? (Number.isFinite(depth) && depth > 0 ? depth : 1) : 0,
    budgetUsd: parent && Number.isFinite(budget) ? budget : null,
  };
}

/** Environment for commands a session runs, so any `freehold` they start knows its parent. */
export function childEnv(sessionId: string, depth: number, remainingUsd: number | null): Record<string, string> {
  const env: Record<string, string> = { [ENV_PARENT]: sessionId, [ENV_DEPTH]: String(depth + 1) };
  if (remainingUsd !== null) env[ENV_BUDGET] = Math.max(0, remainingUsd).toFixed(6);
  return env;
}

function childrenDir(sessionId: string): string {
  return path.join(sessionPaths(sessionId).dir, "children");
}

/**
 * A child writes its running total (its own spend plus its children's) into
 * the parent's session folder, one file per child, so parallel children never
 * race on a shared file.
 */
export function reportToParent(parentId: string, childId: string, info: { costUsd: number; agent?: string; done?: boolean }): void {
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
  costUsd: number;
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
      if (typeof r.costUsd === "number") out.push(r);
    } catch {
      // a half-written file is skipped until the next read
    }
  }
  return out;
}

/** Total spend of this session's sub-agents (each total already includes theirs). */
export function childCost(sessionId: string): number {
  return childReports(sessionId).reduce((sum, r) => sum + r.costUsd, 0);
}
