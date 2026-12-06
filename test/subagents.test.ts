import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { fakeClient, text, bash, tmpHome } from "./helpers.js";
import { fakeApi } from "../uat/harness/fake-api.js";

const home = tmpHome();
const { Agent, meterText } = await import("../src/agent.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession, listSessions, loadMeta, environmentContext } = await import("../src/session.js");
const { parseAgentFile, discoverAgents, resolveAgent, agentOverrides, agentMcpServers, resolveModelAlias } = await import("../src/agents.js");
const { lineageFromEnv, childEnv, reportToParent, childCost } = await import("../src/subagent.js");
const { systemPrompt } = await import("../src/prompt.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../node_modules/.bin/tsx");
const cli = path.resolve(here, "../src/cli.tsx");

function project(): string {
  const proj = fs.realpathSync(fs.mkdtempSync(path.join(home, "proj-")));
  fs.mkdirSync(path.join(proj, ".freehold", "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(proj, ".freehold", "agents", "helper.md"),
    "---\nname: helper\ndescription: Says hi\nmodel: sonnet\neffort: low\nmcp: false\nhooks: no\n---\nAlways greet warmly.\n",
  );
  return proj;
}

test("agent definitions: front matter, aliases, overrides, MCP narrowing", () => {
  const proj = project();
  process.env.HOME = fs.mkdtempSync(path.join(home, "user-"));
  const d = parseAgentFile(path.join(proj, ".freehold", "agents", "helper.md"));
  assert.equal(d.name, "helper");
  assert.equal(d.model, "claude-sonnet-5-5");
  assert.equal(d.effort, "low");
  assert.equal(d.mcp, false);
  assert.equal(d.hooks, false);
  assert.equal(d.prompt, "Always greet warmly.");
  assert.deepEqual(agentOverrides(d), { model: "claude-sonnet-5-5", reasoning_effort: "low" });
  assert.equal(resolveModelAlias("inherit"), undefined);
  assert.equal(resolveModelAlias("claude-opus-5"), "claude-opus-5");

  fs.writeFileSync(path.join(proj, ".freehold", "agents", "gh.md"), "---\ndescription: GitHub only\nmcp: [github, nope]\n---\nUse GitHub.\n");
  const gh = resolveAgent("gh", proj, null);
  assert.deepEqual(gh.mcp, ["github", "nope"]);
  const narrowed = agentMcpServers(gh, { github: { command: "x" }, other: { command: "y" } });
  assert.deepEqual(Object.keys(narrowed.servers), ["github"]);
  assert.deepEqual(narrowed.missing, ["nope"]);
  assert.deepEqual(discoverAgents(proj, null).map((a) => a.name), ["gh", "helper"]);
  assert.throws(() => resolveAgent("missing", proj, null), /available: gh, helper/);
  assert.equal(resolveAgent("./.freehold/agents/gh.md", proj, null).name, "gh");

  // The model sees the list only where it may start sub-agents.
  assert.match(environmentContext(proj, { agents: true }), /freehold -p --agent NAME[\s\S]*- helper: Says hi/);
  assert.doesNotMatch(environmentContext(proj, { agents: false }), /helper/);
});

test("system prompt: sub-agent paragraph, depth, definition", () => {
  const top = systemPrompt("/t.json", { depth: 0, maxDepth: 2 });
  assert.match(top, /Sub-agents\. `freehold -p/);
  assert.doesNotMatch(top, /You were started by another agent/);
  const child = systemPrompt("/t.json", { depth: 1, maxDepth: 2, subagent: true, definition: { name: "helper", prompt: "Greet." } });
  assert.match(child, /Sub-agents you start cannot start their own/);
  assert.match(child, /started by another agent as a sub-agent \(depth 1 of 2\)/);
  assert.match(child, /running as the "helper" agent[\s\S]*Greet\./);
  const leaf = systemPrompt("/t.json", { depth: 2, maxDepth: 2, subagent: true });
  assert.doesNotMatch(leaf, /Sub-agents\. `freehold -p/);
});

test("lineage env, cost roll-up, budget, and hidden child sessions", async () => {
  assert.deepEqual(lineageFromEnv({}), { parent: null, depth: 0, budgetUsd: null, budgets: [], parentPid: null });
  assert.deepEqual(
    lineageFromEnv({ FREEHOLD_PARENT_SESSION: "p1", FREEHOLD_DEPTH: "2", FREEHOLD_BUDGET_USD: "0.5", FREEHOLD_BUDGETS: "p0:2,p1:0.75", FREEHOLD_PARENT_PID: "42" }),
    { parent: "p1", depth: 2, budgetUsd: 0.5, budgets: [{ session: "p0", limitUsd: 2 }, { session: "p1", limitUsd: 0.75 }], parentPid: 42 },
  );
  assert.deepEqual(childEnv("p1", 0, [], 42), { FREEHOLD_PARENT_SESSION: "p1", FREEHOLD_DEPTH: "1", FREEHOLD_PARENT_PID: "42" });

  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(home, "roll-")));
  const parent = createSession(cwd, DEFAULT_CONFIG.model);
  const fake = fakeClient([() => ({ content: [bash("t1", "env | grep ^FREEHOLD_ | sort")] }), () => ({ content: [text("ok")] })]);
  const agent = new Agent(parent, { ...DEFAULT_CONFIG, max_cost_usd: 1 }, fake.client);
  await agent.runTurn("go");
  const result = JSON.stringify(fake.requests[1]!.messages.at(-1));
  assert.match(result, new RegExp(`FREEHOLD_PARENT_SESSION=${parent.id}`));
  assert.match(result, /FREEHOLD_DEPTH=1/);
  assert.match(result, /FREEHOLD_BUDGET_USD=0\.99/);
  assert.match(result, new RegExp(`FREEHOLD_BUDGETS=${parent.id}:1\\b`));

  // Two children report; the parent's meter and budget include them.
  const kid = createSession(cwd, DEFAULT_CONFIG.model, { parent: parent.id, depth: 1, agent: "helper" });
  reportToParent(parent.id, kid.id, { ownUsd: 0.25 });
  reportToParent(parent.id, "other", { ownUsd: 0.5, done: true });
  assert.equal(childCost(parent.id), 0.75);
  const m = agent.meter();
  assert.equal(m.subagentCostUsd, 0.75);
  assert.match(meterText(m), /\(sub-agents \$0\.7500\)/);
  assert.ok(Number(agent.commandEnv().FREEHOLD_BUDGET_USD) < 0.25);
  reportToParent(parent.id, "big", { ownUsd: 1 });
  const before = fake.requests.length;
  const end = await agent.runTurn("more");
  assert.equal(end.reason, "limit");
  assert.equal(fake.requests.length, before, "no model call once children used up the budget");

  // -c and /resume skip sub-agent sessions.
  assert.deepEqual(listSessions(cwd).map((s) => s.id), [parent.id]);
  assert.equal(listSessions(cwd, { subagents: true }).length, 2);
});

function run(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(tsx, [cli, ...args], { cwd, env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

test("end to end: a session starts a sub-agent with --agent through its shell", { timeout: 90_000 }, async () => {
  const proj = project();
  const userHome = fs.mkdtempSync(path.join(home, "user-"));
  const isChild = (req: any) => JSON.stringify(req.system).includes("You were started by another agent");
  const api = await fakeApi((req) => {
    if (isChild(req)) return [{ type: "text", text: "child says hi" }];
    const last = req.messages.at(-1);
    const result = Array.isArray(last.content) && last.content.find((b: any) => b.type === "tool_result");
    if (!result) return [{ type: "tool_use", id: "t1", name: "bash", input: { command: `"${tsx}" "${cli}" -p --agent helper "say hi"`, description: "Ask helper", timeout_s: 60 } }];
    return [{ type: "text", text: `parent got: ${typeof result.content === "string" ? result.content : JSON.stringify(result.content)}` }];
  });
  try {
    const env = { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: "test", HOME: userHome, FREEHOLD_HOME: home };
    for (const k of ["FREEHOLD_PARENT_SESSION", "FREEHOLD_DEPTH", "FREEHOLD_BUDGET_USD", "FREEHOLD_BUDGETS", "FREEHOLD_PARENT_PID"]) delete process.env[k];
    const r = await run(["-p", "delegate a greeting", "--max-cost", "5"], env, proj);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /parent got: child says hi/);

    const top = api.requests.filter((q) => !isChild(q));
    const kid = api.requests.filter(isChild);
    assert.equal(kid.length, 1);
    // The parent was told about sub-agents and the helper definition.
    assert.match(JSON.stringify(top[0].system), /Sub-agents\. `freehold -p/);
    assert.match(JSON.stringify(top[0].messages[0]), /- helper: Says hi/);
    // The child ran as helper: its instructions, model and effort.
    assert.match(JSON.stringify(kid[0].system), /running as the \\"helper\\" agent[\s\S]*Always greet warmly/);
    assert.equal(kid[0].model, "claude-sonnet-5-5");
    assert.equal(kid[0].output_config.effort, "low");
    // Quiet by default: the parent sees the reply and one done line, no progress.
    const seen = JSON.stringify(top[1].messages.at(-1));
    assert.match(seen, /child says hi/);
    assert.match(seen, /done \(done\) in .* · session \d+-\w+/);
    assert.doesNotMatch(seen, /<meter>.*<meter>|●/);
    // The child's cost reached the parent's meter.
    assert.match(seen, /cost \$0\.0015 \(sub-agents \$0\.0005\)/);

    const sessions = listSessions(proj, { subagents: true });
    const parentMeta = sessions.find((s) => !s.parent)!;
    const childMeta = sessions.find((s) => s.parent)!;
    assert.equal(childMeta.parent, parentMeta.id);
    assert.equal(childMeta.depth, 1);
    assert.equal(childMeta.agent, "helper");
    assert.ok(Math.abs(childCost(parentMeta.id) - 0.00049) < 1e-9, String(childCost(parentMeta.id)));
    assert.deepEqual(listSessions(proj).map((s) => s.id), [parentMeta.id]);
    assert.equal(loadMeta(parentMeta.id)!.agent, undefined);

    // Past the depth limit, a sub-agent refuses to start (no API call).
    const n = api.requests.length;
    const deep = await run(["-p", "x"], { ...env, FREEHOLD_PARENT_SESSION: parentMeta.id, FREEHOLD_DEPTH: "3" }, proj);
    assert.equal(deep.code, 3);
    assert.match(deep.stderr, /depth limit/);
    const broke = await run(["-p", "x"], { ...env, FREEHOLD_PARENT_SESSION: parentMeta.id, FREEHOLD_DEPTH: "1", FREEHOLD_BUDGET_USD: "0" }, proj);
    assert.equal(broke.code, 3);
    assert.match(broke.stderr, /max_cost_usd is used up/);
    const bad = await run(["-p", "x", "--agent", "nobody"], env, proj);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /no agent named "nobody" \(available: helper\)/);
    assert.equal(api.requests.length, n);

    const list = await run(["agents"], env, proj);
    assert.match(list.stdout, /^helper — Says hi/m);
  } finally {
    await api.close();
  }
});
