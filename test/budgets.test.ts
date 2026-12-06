// Sub-agent budgets and cost roll-up with several real child processes at once.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpHome } from "./helpers.js";
import { fakeApi, type Block } from "../uat/harness/fake-api.js";

const home = tmpHome();
const { listSessions } = await import("../src/session.js");
const { childCost } = await import("../src/subagent.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../node_modules/.bin/tsx");
const cli = path.resolve(here, "../src/cli.tsx");
/** What one fake API response costs on the default model (100 in, 900 cache read, 20 out on claude-opus-5-5). */
const STEP = 0.00098;
const EPS = 1e-9;

for (const k of ["FREEHOLD_PARENT_SESSION", "FREEHOLD_DEPTH", "FREEHOLD_BUDGET_USD", "FREEHOLD_BUDGETS", "FREEHOLD_PARENT_PID"]) delete process.env[k];

/** Each run gets its own FREEHOLD_HOME so the session list is just its tree. */
function freshHome(): { dir: string; env: Record<string, string> } {
  const dir = fs.mkdtempSync(path.join(home, "h-"));
  process.env.FREEHOLD_HOME = dir;
  const user = fs.mkdtempSync(path.join(dir, "user-"));
  return { dir, env: { FREEHOLD_HOME: dir, HOME: user, ANTHROPIC_API_KEY: "test" } };
}

const roleOf = (req: any): string => JSON.stringify(req.messages[0]).match(/ROLE:(\w+)/)?.[1] ?? "?";
const hasResult = (req: any) => JSON.stringify(req.messages.at(-1)).includes("tool_result");
const sh = (command: string, timeout_s = 90): Block => ({ type: "tool_use", id: `t${Math.random().toString(36).slice(2, 8)}`, name: "bash", input: { command, description: "x", timeout_s } });
const fh = (role: string, marker: string, extra = "") => `"${tsx}" "${cli}" -p ${extra} "ROLE:${role} ${marker}"`;

function run(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(tsx, [cli, ...args], { cwd, env: { ...process.env, ...env }, timeout: 90_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

/** Ground truth: every session's own spend, from its meta (saved after each step). */
function treeSpend(): { top: string; own: number } {
  const all = listSessions(null, { subagents: true });
  return { top: all.find((s) => !s.parent)!.id, own: all.reduce((n, s) => n + s.costUsd, 0) };
}

function killMarked(marker: string): Promise<void> {
  return new Promise((r) => execFile("pkill", ["-9", "-f", marker], () => r()));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("parallel children share the parent's budget; overshoot is at most one step per running agent", { timeout: 120_000 }, async () => {
  const { dir, env } = freshHome();
  const marker = `par-${process.pid}-${Date.now()}`;
  const LIMIT = 0.012; // about three steps for each child once the parent has taken one
  const N = 4;
  const api = await fakeApi((req) => {
    if (roleOf(req) === "kid") return [sh("true")];
    if (!hasResult(req)) return [sh(`for i in $(seq ${N}); do (${fh("kid", marker)}; echo "exit $?") >"${dir}/kid$i.log" 2>&1 & done; wait`)];
    return [{ type: "text", text: "parent done" }];
  }, { delayMs: 100 });
  try {
    const r = await run(["-p", `ROLE:top ${marker}`, "--max-cost", String(LIMIT)], { ...env, ANTHROPIC_BASE_URL: api.url }, dir);
    assert.match(r.stderr, /max_cost_usd/, r.stderr);
    const { top, own } = treeSpend();
    // Every request was paid for and counted exactly once, and the parent sees all of it.
    assert.ok(Math.abs(own - api.requests.length * STEP) < EPS, `${own} vs ${api.requests.length} requests`);
    assert.ok(Math.abs(own - (listSessions(null, { subagents: true }).find((s) => s.id === top)!.costUsd + childCost(top))) < EPS);
    // The budget was used, and the overshoot is bounded by one in-flight step per child.
    assert.ok(own >= LIMIT, `spent ${own}`);
    assert.ok(own <= LIMIT + N * STEP + EPS, `spent ${own}, limit ${LIMIT}, ${api.requests.length} requests`);
    // Several children ran several steps each, so they saw each other's spend live.
    assert.ok(api.requests.filter((q) => roleOf(q) === "kid").length > N, String(api.requests.length));
    for (let i = 1; i <= N; i++) {
      const log = fs.readFileSync(path.join(dir, `kid${i}.log`), "utf8");
      assert.match(log, /used up|\(limit\)/, log);
    }
  } finally {
    await killMarked(marker);
    await api.close();
  }
});

test("grandchildren roll up once and the top budget binds them, whatever the child's own --max-cost", { timeout: 120_000 }, async () => {
  const { dir, env } = freshHome();
  const marker = `gc-${process.pid}-${Date.now()}`;
  const LIMIT = 0.005;
  // Hold each grandkid's first step until both are in. Otherwise a slow start
  // lets one spend the whole budget first, and the other rightly refuses to start.
  let arrived = 0;
  let bothIn!: () => void;
  const ready = new Promise<void>((r) => (bothIn = r));
  const api = await fakeApi(async (req) => {
    const role = roleOf(req);
    if (role === "grandkid") {
      if (!hasResult(req)) {
        if (++arrived === 2) bothIn();
        await Promise.race([ready, new Promise((r) => setTimeout(r, 30_000).unref())]);
      }
      return [sh("true")];
    }
    if (hasResult(req)) return [{ type: "text", text: `${role} done` }];
    if (role === "kid") return [sh(`${fh("grandkid", marker)} & ${fh("grandkid", marker)} & wait`)];
    return [sh(fh("kid", marker, "--max-cost 1"))];
  }, { delayMs: 100 });
  try {
    await run(["-p", `ROLE:top ${marker}`, "--max-cost", String(LIMIT)], { ...env, ANTHROPIC_BASE_URL: api.url }, dir);
    const all = listSessions(null, { subagents: true });
    assert.equal(all.length, 4, "top, kid and two grandkids");
    assert.deepEqual(all.map((s) => s.depth ?? 0).sort(), [0, 1, 2, 2]);
    const { top, own } = treeSpend();
    assert.ok(Math.abs(own - api.requests.length * STEP) < EPS, `${own} vs ${api.requests.length} requests`);
    const topMeta = all.find((s) => s.id === top)!;
    assert.ok(Math.abs(own - (topMeta.costUsd + childCost(top))) < EPS, `top sees ${topMeta.costUsd + childCost(top)}, spent ${own}`);
    assert.ok(own >= LIMIT, `spent ${own}`);
    // Only the two grandchildren can be mid-step when the limit is crossed.
    assert.ok(own <= LIMIT + 2 * STEP + EPS, `spent ${own}, limit ${LIMIT}`);
  } finally {
    await killMarked(marker);
    await api.close();
  }
});

test("a killed child keeps its spend, and its own sub-agents stop instead of running on unseen", { timeout: 120_000 }, async () => {
  const { dir, env } = freshHome();
  const marker = `kill-${process.pid}-${Date.now()}`;
  const api = await fakeApi((req) => {
    const role = roleOf(req);
    if (role === "grandkid") return [sh("true")];
    if (hasResult(req)) return [{ type: "text", text: `${role} done` }];
    if (role === "kid") return [sh(fh("grandkid", marker))];
    // The parent's command timeout SIGKILLs the child's process group, as Esc does.
    return [sh(fh("kid", marker), 8)];
  }, { delayMs: 150 });
  try {
    const r = await run(["-p", `ROLE:top ${marker}`], { ...env, ANTHROPIC_BASE_URL: api.url }, dir);
    assert.equal(r.code, 0, r.stderr);
    const grand = () => api.requests.filter((q) => roleOf(q) === "grandkid").length;
    assert.ok(grand() > 2, "the grandchild got going before the kill");
    await sleep(1500);
    const settled = grand();
    await sleep(1500);
    assert.equal(grand(), settled, "the grandchild stopped once its parent was killed");

    const all = listSessions(null, { subagents: true });
    const kid = all.find((s) => s.depth === 1)!;
    assert.ok(Math.abs(kid.costUsd - STEP) < EPS, "the killed child's completed step is on record");
    const { top, own } = treeSpend();
    const topMeta = all.find((s) => s.id === top)!;
    assert.ok(Math.abs(own - (topMeta.costUsd + childCost(top))) < EPS, `top sees ${topMeta.costUsd + childCost(top)}, spent ${own}`);
    // At most the grandchild's in-flight step at the moment it stopped is unrecorded.
    const n = api.requests.length;
    assert.ok(own <= n * STEP + EPS && own >= (n - 1) * STEP - EPS, `spent ${own} for ${n} requests`);
  } finally {
    await killMarked(marker);
    await api.close();
  }
});

test("concurrent report and meta writes never show a torn or missing report", { timeout: 60_000 }, async () => {
  freshHome();
  const { createSession } = await import("../src/session.js");
  const { treeCost } = await import("../src/subagent.js");
  const top = createSession(home, "claude-opus-5-5");
  const kid = createSession(home, "claude-opus-5-5", { parent: top.id, depth: 1 });
  const STEPS = 2000;
  // The parent rewrites its meta, the kid and five siblings report, a grandchild reports to the kid.
  const writers: [string, string][] = [[top.id, "-"], [top.id, kid.id], [kid.id, "grand"], ...[1, 2, 3, 4, 5].map((i): [string, string] => [top.id, `sib${i}`])];
  const writer = path.resolve(here, "fixtures/report-writer.ts");
  let running = writers.length;
  const done = Promise.all(
    writers.map(([p, c]) => new Promise<void>((resolve, reject) => {
      const ch = spawn(tsx, [writer, p, c, String(STEPS)], { env: process.env, stdio: ["ignore", "ignore", "inherit"] });
      ch.on("exit", (code) => (running--, code === 0 ? resolve() : reject(new Error(`writer exit ${code}`))));
    })),
  );
  // Every value only grows, so a dip means a report was torn, skipped or lost.
  let last = 0;
  let reads = 0;
  while (running > 0) {
    const now = treeCost(top.id);
    assert.ok(now >= last - EPS, `total fell from ${last} to ${now}`);
    last = now;
    reads++;
    await sleep(1);
  }
  await done;
  assert.ok(reads > 10, `only ${reads} reads overlapped the writers`);
  assert.ok(Math.abs(treeCost(top.id) - writers.length * STEPS / 1000) < EPS, String(treeCost(top.id)));
});

test("a sub-agent obeys the smaller of its own max_cost_usd and what is left of every budget above it", async () => {
  freshHome();
  const { createSession, saveMeta, loadMeta } = await import("../src/session.js");
  const { Agent } = await import("../src/agent.js");
  const { DEFAULT_CONFIG } = await import("../src/config.js");
  const { treeCost, lineageFromEnv, childEnv, reportToParent } = await import("../src/subagent.js");
  const { fakeClient, bash } = await import("./helpers.js");
  const loop = () => fakeClient([() => ({ content: [bash("c", "true")] })]);

  const top = createSession(home, DEFAULT_CONFIG.model);
  saveMeta({ ...top, costUsd: 0.5 });
  const notices: string[] = [];
  // The parent's remaining budget is the tighter one: 2.5 steps.
  const a = createSession(home, DEFAULT_CONFIG.model, { parent: top.id, depth: 1 });
  const fa = loop();
  const kidA = new Agent(a, { ...DEFAULT_CONFIG, max_cost_usd: 1 }, fa.client);
  kidA.ancestorBudgets = [{ session: top.id, limitUsd: 0.5 + 2.5 * STEP }];
  kidA.on((e) => e.type === "notice" && notices.push(e.text));
  assert.equal((await kidA.runTurn("go")).reason, "limit");
  assert.equal(fa.requests.length, 3);
  assert.match(notices.at(-1)!, /the parent session's max_cost_usd \(\$0\.50245\) is used up/);
  assert.ok(Math.abs(treeCost(top.id) - (0.5 + 3 * STEP)) < EPS, "the parent sees the child's spend");

  // Its own limit is the tighter one; the budgets above still pass down to its sub-agents.
  const b = createSession(home, DEFAULT_CONFIG.model, { parent: top.id, depth: 1 });
  const fb = loop();
  const kidB = new Agent(b, { ...DEFAULT_CONFIG, max_cost_usd: 1.5 * STEP }, fb.client);
  kidB.ancestorBudgets = [{ session: top.id, limitUsd: 10 }];
  kidB.on((e) => e.type === "notice" && notices.push(e.text));
  assert.equal((await kidB.runTurn("go")).reason, "limit");
  assert.equal(fb.requests.length, 2);
  assert.match(notices.at(-1)!, /^stopped: max_cost_usd \(\$0\.00147\) reached/);
  const env = kidB.commandEnv();
  assert.equal(env.FREEHOLD_BUDGETS, `${top.id}:10,${b.id}:${1.5 * STEP}`);
  assert.equal(env.FREEHOLD_PARENT_PID, String(process.pid));
  const lin = lineageFromEnv(env);
  assert.deepEqual(lin.budgets, [{ session: top.id, limitUsd: 10 }, { session: b.id, limitUsd: 1.5 * STEP }]);
  assert.equal(lin.parentPid, process.pid);
  assert.equal(lin.budgetUsd, 0, "kidB has nothing left to give");
  assert.deepEqual(lineageFromEnv({ FREEHOLD_BUDGETS: "x:1" }).budgets, [], "budgets only count for a sub-agent");
  assert.equal(childEnv("p", 0).FREEHOLD_BUDGETS, undefined);

  // Sums run down the tree once: older total-style reports are taken as they are, loops are ignored.
  const before = treeCost(top.id);
  reportToParent(b.id, "legacy", { ownUsd: 0 });
  const dir = path.join(process.env.FREEHOLD_HOME!, "sessions", b.id, "children");
  fs.writeFileSync(path.join(dir, "legacy.json"), JSON.stringify({ id: "legacy", costUsd: 0.25 }));
  fs.writeFileSync(path.join(dir, "loop.json"), JSON.stringify({ id: top.id, ownUsd: 7 }));
  assert.ok(Math.abs(treeCost(top.id) - (before + 0.25)) < EPS, String(treeCost(top.id) - before));
  assert.equal(loadMeta(b.id)!.costUsd, 2 * STEP, "spend is saved after every step");
});
