// Agent definitions (NAME.md files that give a run a persona and settings) and
// sub-agents (`freehold -p` runs started from a session's shell). Sub-agents
// are driven for real: the fake model of a headless parent runs the built CLI
// from its shell, and the child talks to the same fake model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { World, cli, fakeApi, noPty, uniqueTag, waitGone, waitPids, type Block, type Run } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder
const text = (t: string): Block[] => [{ type: "text", text: t }];
const bash = (id: string, command: string): Block[] => [{ type: "tool_use", id, name: "bash", input: { command, description: "run the command" } }];
/** Quote for bash. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** The shell command that starts a sub-agent with `task` (and any extra shell after it). */
const freeholdCmd = (task: string) => `${sh(process.execPath)} ${sh(cli)} -p ${sh(task)}`;

const blocks = (m: any): any[] => (Array.isArray(m?.content) ? m.content : [{ type: "text", text: m?.content ?? "" }]);
/** The text of a request's first message. */
const firstMessage = (req: any): string => blocks(req.messages[0]).map((b) => b.text ?? "").join("\n");
const systemText = (req: any): string => (typeof req.system === "string" ? req.system : JSON.stringify(req.system));
const afterTool = (req: any) => blocks(req.messages.at(-1)).some((b) => b.type === "tool_result");
/** The output of the last tool call, as the model was sent it. */
const toolResult = (req: any): string => {
  const r = blocks(req.messages.at(-1)).find((b) => b.type === "tool_result");
  return typeof r?.content === "string" ? r.content : (r?.content ?? []).map((b: any) => b.text ?? "").join("\n");
};
const toolNames = (req: any): string[] => req.tools.map((t: any) => t.name);
/** The MCP servers whose tools a request offered. */
const mcpServersOffered = (req: any): string[] =>
  [...new Set(toolNames(req).filter((n) => n.startsWith("mcp__")).map((n) => n.split("__")[1]!))].sort();

/** The session id a headless run reports on its `done` line. */
function sessionId(stderr: string): string {
  const id = stderr.match(/^done .* · session (\S+)$/m)?.[1];
  assert.ok(id, `a session id on stderr:\n${stderr}`);
  return id;
}

/** Cost and sub-agent cost from each meter line on stderr, in order. */
const meters = (stderr: string) =>
  [...stderr.matchAll(/<meter>.*?cost \$([\d.]+)(?: \(sub-agents \$([\d.]+)\))?.*?<\/meter>/g)].map((m) => ({ cost: Number(m[1]), sub: Number(m[2] ?? 0) }));

const read = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");

function agentFile(w: World, file: string, front: string, body: string): string {
  return w.write(file, `---\n${front.trim()}\n---\n${body}\n`);
}

/** Start a headless run and keep its process id (the harness's run() doesn't expose it). */
function startRun(w: World, args: string[], env: Record<string, string>): { pid: number; done: Promise<Run> } {
  const p = w.start(args, { env });
  let stdout = "";
  let stderr = "";
  p.stdout!.on("data", (b) => (stdout += b));
  p.stderr!.on("data", (b) => (stderr += b));
  p.stdin!.end();
  const done = new Promise<Run>((resolve) =>
    p.on("exit", (code, sig) => resolve({ code: code ?? 128 + (sig ? os.constants.signals[sig] : 0), stdout, stderr })),
  );
  return { pid: p.pid!, done };
}

// ---- agent-definitions -----------------------------------------------------

test("agent-definitions: found in agents/ folders like skills, a later folder wins, listed by `freehold agents`", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  try {
    execFileSync("git", ["init", "-q"], { cwd: w.cwd });
    const sub = path.join(w.cwd, "pkg", "app");
    fs.mkdirSync(sub, { recursive: true });
    const homeClaude = path.join(w.home, ".claude", "agents");
    const defs: [string, string][] = [
      ["home-claude", homeClaude],
      ["home-freehold", path.join(w.freeholdHome, "agents")],
      ["root-claude", path.join(w.cwd, ".claude", "agents")],
      ["root-freehold", path.join(w.cwd, ".freehold", "agents")],
      ["here-freehold", path.join(sub, ".freehold", "agents")],
    ];
    for (const [name, dir] of defs) agentFile(w, path.join(dir, `${name}.md`), `name: ${name}\ndescription: ${name} describes itself`, `BODY-OF-${name}`);
    agentFile(w, path.join(homeClaude, "clash.md"), "name: clash\ndescription: the clash from home", "CLASH-FROM-HOME");
    const clash = agentFile(w, path.join(w.cwd, "pkg", ".claude", "agents", "clash.md"), "name: clash\ndescription: the clash from pkg", "CLASH-FROM-PKG");
    agentFile(w, path.join(path.dirname(w.cwd), ".claude", "agents", "above.md"), "name: above\ndescription: above the repo root", "ABOVE");

    const list = await w.run(["agents", "-C", sub]);
    assert.equal(list.code, 0, list.stderr);
    for (const [name] of defs) assert.match(list.stdout, new RegExp(`^${name} — ${name} describes itself$`, "m"), list.stdout);
    assert.match(list.stdout, /^clash — the clash from pkg$/m);
    assert.doesNotMatch(list.stdout, /the clash from home/);
    assert.ok(list.stdout.includes(path.relative(w.cwd, clash)), `the winning file's path is shown:\n${list.stdout}`);
    assert.doesNotMatch(list.stdout, /^above/m, "a definition above the repo root isn't found");

    const r = await w.run(["-p", "-C", sub, "--agent", "clash", "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(systemText(api.requests[0]).includes("CLASH-FROM-PKG"), "the winning body is in the system prompt");
    assert.ok(!systemText(api.requests[0]).includes("CLASH-FROM-HOME"));

    const home = await w.run(["-p", "-C", sub, "--agent", "home-claude", "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(home.code, 0, home.stderr);
    assert.ok(systemText(api.requests[1]).includes("BODY-OF-home-claude"));
  } finally {
    await api.close();
  }
});

test("agent-definitions: -a FILE.md runs as a definition file anywhere, Claude Code front matter included", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("reviewed"));
  const w = new World();
  try {
    agentFile(w, "notes/reviewer.md", "name: reviewer\ndescription: Reviews code\ntools: Read, Grep, Bash\ncolor: blue", "You are REVIEWER-PERSONA. Look for bugs.");
    const r = await w.run(["-p", "-a", "notes/reviewer.md", "check it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "reviewed");
    assert.ok(systemText(api.requests[0]).includes("You are REVIEWER-PERSONA. Look for bugs."), "the body is in the system prompt");
  } finally {
    await api.close();
  }
});

test("agent-definitions: front matter model can be an id, a family alias, or inherit", { timeout: 90_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    w.configure({ model: "claude-sonnet-5" });
    const model = async (front: string) => {
      const file = agentFile(w, `defs/${api.requests.length}.md`, front, "Do it.");
      const r = await w.run(["-p", "-a", file, "task"], { env });
      assert.equal(r.code, 0, r.stderr);
      return api.requests.at(-1).model as string;
    };
    assert.equal(await model("model: claude-haiku-5-5"), "claude-haiku-5-5");
    for (const family of ["opus", "sonnet", "haiku", "fable"]) {
      assert.match(await model(`model: ${family}`), new RegExp(`^claude-${family}-`), `${family} picks a ${family} model`);
    }
    assert.equal(await model("model: inherit"), "claude-sonnet-5", "inherit keeps the session's model");
  } finally {
    await api.close();
  }
});

test("agent-definitions: effort applies; flags beat the definition, which beats config.json", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    w.configure({ model: "claude-haiku-5-5", reasoning_effort: "low" });
    agentFile(w, "tuned.md", "name: tuned\nmodel: claude-sonnet-5\neffort: medium", "Tuned.");
    const sent = () => ({ model: api.requests.at(-1).model, effort: api.requests.at(-1).output_config?.effort });

    const plain = await w.run(["-p", "task"], { env });
    assert.equal(plain.code, 0, plain.stderr);
    assert.deepEqual(sent(), { model: "claude-haiku-5-5", effort: "low" }, "config.json alone");

    const def = await w.run(["-p", "-a", "tuned.md", "task"], { env });
    assert.equal(def.code, 0, def.stderr);
    assert.deepEqual(sent(), { model: "claude-sonnet-5", effort: "medium" }, "the definition beats config.json");

    const flags = await w.run(["-p", "-a", "tuned.md", "-m", "claude-opus-5", "-e", "high", "task"], { env });
    assert.equal(flags.code, 0, flags.stderr);
    assert.deepEqual(sent(), { model: "claude-opus-5", effort: "high" }, "flags beat the definition");
  } finally {
    await api.close();
  }
});

test("agent-definitions: /agents in a session lists the definitions", { skip: noPty, timeout: 90_000 }, async () => {
  const w = new World();
  agentFile(w, ".freehold/agents/reviewer.md", "name: reviewer\ndescription: Reviews a diff for bugs", "Review.");
  agentFile(w, ".claude/agents/planner.md", "name: planner\ndescription: Plans the work", "Plan.");
  const t = w.term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    const mark = t.raw.length;
    await t.submit("/agents");
    await t.waitFor("the list", () => /reviewer\s+Reviews a diff for bugs/.test(t.text(mark)) && /planner\s+Plans the work/.test(t.text(mark)));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

// ---- agent-extensions --------------------------------------------------------

test("agent-extensions: mcp true/false/a list (comma, [a, b] or YAML) chooses the MCP servers", { timeout: 120_000 }, async () => {
  const tag = uniqueTag("uat-agent-mcp");
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  w.mcpServers({ one: { tag }, two: { tag }, three: { tag } });
  try {
    const cases: [string, string, string[]][] = [
      ["default", "description: no mcp line", ["one", "three", "two"]],
      ["all", "mcp: true", ["one", "three", "two"]],
      ["none", "mcp: false", []],
      ["comma", "mcp: one, three", ["one", "three"]],
      ["bracket", "mcp: [two, three]", ["three", "two"]],
      ["yaml", "mcp:\n  - one\n  - two", ["one", "two"]],
    ];
    for (const [name, front, servers] of cases) {
      agentFile(w, `.freehold/agents/${name}.md`, `name: ${name}\n${front}`, "Work.");
      const r = await w.run(["-p", "--agent", name, "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(mcpServersOffered(api.requests.at(-1)), servers, `${name} (${front.replace(/\n/g, " ")})`);
    }
    await waitGone(tag);
  } finally {
    await api.close();
  }
});

test("agent-extensions: a server name that isn't configured gets a warning and is skipped", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-agent-mcp");
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  w.mcpServers({ one: { tag } });
  try {
    agentFile(w, ".freehold/agents/wishful.md", "name: wishful\nmcp: one, nosuch", "Work.");
    const r = await w.run(["-p", "--agent", "wishful", "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /wishful.*nosuch/, "a warning names the missing server");
    assert.deepEqual(mcpServersOffered(api.requests[0]), ["one"]);
    await waitGone(tag);
  } finally {
    await api.close();
  }
});

test("agent-extensions: hooks: false turns the configured hooks off; by default they run", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  w.configure({ hooks: { SessionStart: [{ command: "echo HOOK-WAS-HERE" }] } });
  try {
    agentFile(w, ".freehold/agents/plain.md", "name: plain", "Work.");
    agentFile(w, ".freehold/agents/unhooked.md", "name: unhooked\nhooks: false", "Work.");
    const plain = await w.run(["-p", "--agent", "plain", "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(plain.code, 0, plain.stderr);
    assert.ok(firstMessage(api.requests[0]).includes("HOOK-WAS-HERE"), "the SessionStart hook ran");
    const off = await w.run(["-p", "--agent", "unhooked", "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(off.code, 0, off.stderr);
    assert.ok(!firstMessage(api.requests[1]).includes("HOOK-WAS-HERE"), "hooks: false kept it from running");
  } finally {
    await api.close();
  }
});

test("agent-extensions: --no-mcp and --no-hooks win over a definition that asks for them", { timeout: 90_000 }, async () => {
  const tag = uniqueTag("uat-agent-mcp");
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  w.mcpServers({ one: { tag } });
  w.configure({ hooks: { SessionStart: [{ command: "echo HOOK-WAS-HERE" }] } });
  try {
    agentFile(w, ".freehold/agents/eager.md", "name: eager\nmcp: one\nhooks: true", "Work.");
    const asked = await w.run(["-p", "--agent", "eager", "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(asked.code, 0, asked.stderr);
    assert.deepEqual(mcpServersOffered(api.requests[0]), ["one"]);
    assert.ok(firstMessage(api.requests[0]).includes("HOOK-WAS-HERE"));

    const off = await w.run(["-p", "--agent", "eager", "--no-mcp", "--no-hooks", "task"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(off.code, 0, off.stderr);
    assert.deepEqual(mcpServersOffered(api.requests[1]), [], "--no-mcp wins");
    assert.ok(!firstMessage(api.requests[1]).includes("HOOK-WAS-HERE"), "--no-hooks wins");
    await waitGone(tag);
  } finally {
    await api.close();
  }
});

test("agent-extensions: `freehold agents` shows mcp/hooks only when they aren't the defaults", { timeout: 60_000 }, async () => {
  const w = new World();
  agentFile(w, ".freehold/agents/narrow.md", "name: narrow\ndescription: Few servers\nmcp: [github, docs]", "Work.");
  agentFile(w, ".freehold/agents/bare.md", "name: bare\ndescription: Nothing extra\nmcp: false\nhooks: false", "Work.");
  agentFile(w, ".freehold/agents/plain.md", "name: plain\ndescription: Defaults", "Work.");
  const r = await w.run(["agents"]);
  assert.equal(r.code, 0, r.stderr);
  // Each definition is a line starting at column 0, followed by indented details.
  const entry = (name: string) => r.stdout.split(/\n(?=\S)/).find((e) => e.startsWith(`${name} `)) ?? assert.fail(`${name} listed:\n${r.stdout}`);
  assert.match(entry("narrow"), /mcp: github, docs/);
  assert.doesNotMatch(entry("narrow"), /hooks/);
  assert.match(entry("bare"), /mcp: off/);
  assert.match(entry("bare"), /hooks: off/);
  assert.doesNotMatch(entry("plain"), /mcp|hooks/);
});

test("agent-extensions: /agents shows mcp/hooks settings and /status shows what the session started and why", { skip: noPty, timeout: 120_000 }, async () => {
  const tag = uniqueTag("uat-agent-mcp");
  const w = new World();
  w.mcpServers({ one: { tag }, two: { tag } });
  w.configure({ hooks: { SessionStart: [{ command: "true" }] } });
  agentFile(w, ".freehold/agents/narrow.md", "name: narrow\ndescription: Only one server\nmcp: one\nhooks: false", "Work.");
  const t = w.term(["--agent", "narrow"]);
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.waitFor("the MCP summary", () => /MCP: 1\/1 servers? connected/.test(t.text()));
    let mark = t.raw.length;
    await t.submit("/status");
    await t.waitFor("the status", () => /hooks\s+off/.test(t.text(mark)));
    const status = t.text(mark);
    assert.match(status, /mcp\s+1\/1 connected: one .*narrow.*mcp: one/, status);
    assert.doesNotMatch(status, /mcp\s+.*\btwo\b/);
    assert.match(status, /hooks\s+off .*narrow.*hooks: false/, status);

    mark = t.raw.length;
    await t.submit("/agents");
    await t.waitFor("the list", () => /narrow.*Only one server.*mcp: one · hooks: off/.test(t.text(mark)));
    assert.equal(await t.quit(), 0);
    await waitGone(tag);
  } finally {
    await t.kill();
  }
});

// ---- subagent-runs -----------------------------------------------------------

test("subagent-runs: commands a session runs get the sub-agent environment", { timeout: 60_000 }, async () => {
  const api = await fakeApi((req) => (afterTool(req) ? text("listed") : bash("t1", "env | grep '^FREEHOLD_' | sort")));
  const w = new World();
  try {
    const run = startRun(w, ["-p", "show the env", "-m", "claude-opus-5-5", "--max-cost", "5"], { ANTHROPIC_BASE_URL: api.url });
    const r = await run.done;
    assert.equal(r.code, 0, r.stderr);
    const out = toolResult(api.requests[1]);
    const env = Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
    const id = sessionId(r.stderr);
    assert.equal(env.FREEHOLD_PARENT_SESSION, id, out);
    assert.equal(env.FREEHOLD_DEPTH, "1");
    assert.equal(env.FREEHOLD_PARENT_PID, String(run.pid));
    assert.equal(env.FREEHOLD_BUDGETS, `${id}:5`);
    const left = Number(env.FREEHOLD_BUDGET_USD);
    assert.ok(left > 4.9 && left < 5, `FREEHOLD_BUDGET_USD is what is left of $5 after one call: ${env.FREEHOLD_BUDGET_USD}`);
  } finally {
    await api.close();
  }
});

test("subagent-runs: a freehold -p started from a session's shell prints only its reply and one done line", { timeout: 90_000 }, async () => {
  const w = new World();
  const out = path.join(w.cwd, "child.out");
  const err = path.join(w.cwd, "child.err");
  const api = await fakeApi((req) => {
    if (firstMessage(req).includes("the child task")) return afterTool(req) ? text("the child's final reply") : bash("c1", "echo child-step-output");
    return afterTool(req) ? text("parent done") : bash("p1", `${freeholdCmd("the child task")} >${sh(out)} 2>${sh(err)}`);
  });
  try {
    const r = await w.run(["-p", "the parent task"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 80_000 });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.filter((q) => firstMessage(q).includes("the child task")).length, 2, "the child ran a command, then answered");
    assert.equal(read(out), "the child's final reply\n");
    const lines = read(err).split("\n").filter(Boolean);
    assert.equal(lines.length, 1, `one line on stderr:\n${read(err)}`);
    assert.match(lines[0]!, /^done \(done\) in .* · session \S+$/);
  } finally {
    await api.close();
  }
});

test("subagent-runs: --quiet makes any headless run print only its reply and one done line", { timeout: 60_000 }, async () => {
  const api = await fakeApi((req) => (afterTool(req) ? text("quiet reply") : bash("t1", "echo some-output")));
  try {
    const r = await new World().run(["-p", "--quiet", "do it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, "quiet reply\n");
    const lines = r.stderr.split("\n").filter(Boolean);
    assert.equal(lines.length, 1, `one line on stderr:\n${r.stderr}`);
    assert.match(lines[0]!, /^done \(done\) in .* · session \S+$/);
  } finally {
    await api.close();
  }
});

test("subagent-runs: the first message lists the agent definitions, in a session and in its sub-agent", { timeout: 90_000 }, async () => {
  const w = new World();
  agentFile(w, ".freehold/agents/helper.md", "name: helper\ndescription: Helps with chores", "Help.");
  const api = await fakeApi((req) => {
    if (firstMessage(req).includes("the child task")) return text("child done");
    return afterTool(req) ? text("parent done") : bash("p1", `${freeholdCmd("the child task")}`);
  });
  try {
    const r = await w.run(["-p", "the parent task"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 80_000 });
    assert.equal(r.code, 0, r.stderr);
    const parent = api.requests.find((q) => firstMessage(q).includes("the parent task"));
    const child = api.requests.find((q) => firstMessage(q).includes("the child task"));
    assert.ok(child, "the sub-agent called the model");
    for (const [who, req] of [["session", parent], ["sub-agent", child]] as const) {
      assert.match(firstMessage(req), /- helper: Helps with chores/, `the ${who}'s first message lists helper`);
    }
  } finally {
    await api.close();
  }
});

test("subagent-runs: sub-agents get the configured MCP servers and hooks by default", { timeout: 90_000 }, async () => {
  const tag = uniqueTag("uat-sub-mcp");
  const w = new World();
  w.mcpServers({ one: { tag } });
  w.configure({ hooks: { SessionStart: [{ command: "echo HOOK-WAS-HERE" }] } });
  const api = await fakeApi((req) => {
    if (firstMessage(req).includes("the child task")) return text("child done");
    return afterTool(req) ? text("parent done") : bash("p1", freeholdCmd("the child task"));
  });
  try {
    const r = await w.run(["-p", "the parent task"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 80_000 });
    assert.equal(r.code, 0, r.stderr);
    const child = api.requests.find((q) => firstMessage(q).includes("the child task"));
    assert.ok(child, "the sub-agent called the model");
    assert.deepEqual(mcpServersOffered(child), ["one"], "the sub-agent offers the MCP server's tools");
    assert.ok(firstMessage(child).includes("HOOK-WAS-HERE"), "the sub-agent ran the SessionStart hook");
    await waitGone(tag);
  } finally {
    await api.close();
  }
});

// ---- subagent-budgets / subagent-depth ---------------------------------------

/**
 * A model for a chain of agents: the one given "task-level-N" starts
 * "task-level-N+1" from its shell (up to `deepest`), recording that command's
 * exit code and stderr in `<dir>/exitN+1` and `<dir>/errN+1`, then answers.
 */
const chain = (dir: string, deepest: number) => (req: any): Block[] => {
  const n = Number(firstMessage(req).match(/task-level-(\d)/)?.[1]);
  if (afterTool(req) || n >= deepest) return text(`level ${n} done`);
  const next = n + 1;
  return bash(`l${n}`, `${freeholdCmd(`task-level-${next}`)} 2>${sh(path.join(dir, `err${next}`))}; echo $? >${sh(path.join(dir, `exit${next}`))}`);
};
const level = (req: any) => Number(firstMessage(req).match(/task-level-(\d)/)?.[1]);

test("subagent-budgets: a sub-agent's cost counts in its parent's meter and in every session above", { timeout: 120_000 }, async () => {
  const w = new World();
  const api = await fakeApi(chain(w.cwd, 2));
  try {
    const r = await w.run(["-p", "task-level-0", "-m", "claude-opus-5-5"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 110_000 });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(read(path.join(w.cwd, "exit1")).trim(), "0", read(path.join(w.cwd, "err1")));
    assert.equal(read(path.join(w.cwd, "exit2")).trim(), "0", read(path.join(w.cwd, "err2")));
    // Every call has the same fake usage and model, so each costs the same: c.
    assert.deepEqual(api.requests.map(level).sort(), [0, 0, 1, 1, 2]);
    // The meter that comes with the result of the command that ran the sub-agent
    // already counts its two calls and its own sub-agent's one; the next adds c.
    const m = meters(r.stderr);
    assert.equal(m.length, 2, r.stderr);
    const c = m[1]!.cost - m[0]!.cost;
    assert.ok(c > 0, r.stderr);
    const tol = 0.0003;
    assert.ok(Math.abs(m[0]!.sub - 3 * c) < tol, `sub-agent cost ${m[0]!.sub} ≈ 3 × ${c}`);
    assert.ok(Math.abs(m[0]!.cost - 4 * c) < tol, `session cost ${m[0]!.cost} ≈ own ${c} + sub-agents 3 × ${c}`);
    assert.equal(m[1]!.sub, m[0]!.sub);
    // The model sees it too: the meter comes with the command's result.
    const seen = api.requests.find((q) => level(q) === 0 && afterTool(q));
    assert.match(JSON.stringify(seen.messages.at(-1)), new RegExp(`cost \\$${m[0]!.cost.toFixed(4)} \\(sub-agents \\$${m[0]!.sub.toFixed(4)}\\)`));
  } finally {
    await api.close();
  }
});

test("subagent-budgets: a sub-agent refuses to start with exit 3 once its parent's budget is used up", { timeout: 60_000 }, async () => {
  const w = new World();
  const api = await fakeApi(chain(w.cwd, 1));
  try {
    const r = await w.run(["-p", "task-level-0", "-m", "claude-opus-5-5", "--max-cost", "0.000001"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(read(path.join(w.cwd, "exit1")).trim(), "3", `the sub-agent exits 3\n${r.stderr}`);
    assert.match(read(path.join(w.cwd, "err1")), /max_cost_usd/, "and says why");
    assert.ok(!api.requests.some((q) => level(q) === 1), "the sub-agent made no model call");
  } finally {
    await api.close();
  }
});

test("subagent-depth: by default two levels of sub-agents run and a third refuses with exit 3", { timeout: 120_000 }, async () => {
  const w = new World();
  const api = await fakeApi(chain(w.cwd, 3));
  try {
    const r = await w.run(["-p", "task-level-0"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 110_000 });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(read(path.join(w.cwd, "exit1")).trim(), "0", read(path.join(w.cwd, "err1")));
    assert.equal(read(path.join(w.cwd, "exit2")).trim(), "0", read(path.join(w.cwd, "err2")));
    assert.equal(read(path.join(w.cwd, "exit3")).trim(), "3", "the third level refuses with exit 3");
    assert.match(read(path.join(w.cwd, "err3")), /max_agent_depth 2/);
    const levels = new Set(api.requests.map(level));
    assert.deepEqual([...levels].sort(), [0, 1, 2], "levels 1 and 2 called the model; level 3 didn't");
  } finally {
    await api.close();
  }
});

test("subagent-depth: max_agent_depth 0 turns sub-agents off", { timeout: 60_000 }, async () => {
  const w = new World();
  w.configure({ max_agent_depth: 0 });
  const api = await fakeApi(chain(w.cwd, 1));
  try {
    const r = await w.run(["-p", "task-level-0"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(read(path.join(w.cwd, "exit1")).trim(), "3", "the sub-agent refuses with exit 3");
    assert.match(read(path.join(w.cwd, "err1")), /max_agent_depth 0/);
    assert.ok(!api.requests.some((q) => level(q) === 1), "the sub-agent made no model call");
  } finally {
    await api.close();
  }
});

// ---- subagent-parent-gone ----------------------------------------------------

test("subagent-parent-gone: a sub-agent stops itself when its parent process is killed", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-orphan");
  const w = new World();
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const api = await fakeApi(async (req) => {
    if (firstMessage(req).includes(tag)) {
      await held; // the child's model call hangs until the test ends
      return text("child done");
    }
    return afterTool(req) ? text("parent done") : bash("p1", freeholdCmd(`child task ${tag}`));
  });
  const parent = startRun(w, ["-p", "the parent task"], { ANTHROPIC_BASE_URL: api.url });
  try {
    const until = Date.now() + 40_000;
    while (!api.requests.some((q) => firstMessage(q).includes(tag))) {
      assert.ok(Date.now() < until, "the sub-agent never called the model");
      await new Promise((r) => setTimeout(r, 100));
    }
    await waitPids(tag, (n) => n >= 1, "the sub-agent is running");
    process.kill(parent.pid, "SIGKILL");
    await parent.done;
    await waitGone(tag); // fails if the sub-agent is still running after 10 s
  } finally {
    release();
    try {
      process.kill(parent.pid, "SIGKILL");
    } catch {
      // already gone
    }
    await api.close();
  }
});

// ---- more subagent-budgets / subagent-process-groups -------------------------

const MODEL = "claude-opus-5-5";
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Polls until `ok()`; fails after `ms`. */
async function until(what: string, ok: () => boolean, ms = 40_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await pause(100);
  }
}
const bashTimeout = (id: string, command: string, timeout_s: number): Block[] => [
  { type: "tool_use", id, name: "bash", input: { command, description: "run the command", timeout_s } },
];
/** How many tool results a request carries: the steps its agent has finished. */
const stepsDone = (req: any) => req.messages.filter((m: any) => blocks(m).some((b) => b.type === "tool_result")).length;
const requestsFor = (api: { requests: any[] }, marker: string) => api.requests.filter((q) => firstMessage(q).includes(marker));

/**
 * What one model call costs. Every fake call has the same usage and every
 * agent here runs the same model, so each call costs exactly this.
 */
async function oneCallCost(): Promise<number> {
  const api = await fakeApi(() => text("ok"));
  try {
    const r = await new World().run(["-p", "--json", "-m", MODEL, "calibrate"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const result = r.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((e) => e.type === "result");
    const c = result?.meter?.costUsd;
    assert.ok(typeof c === "number" && c > 0, r.stdout);
    return c;
  } finally {
    await api.close();
  }
}
const usd = (n: number) => n.toFixed(8);

test("subagent-budgets: a killed sub-agent keeps the spend of the steps it finished, not the one in flight", { timeout: 90_000 }, async () => {
  const c = await oneCallCost();
  const tag = uniqueTag("uat-killed");
  const w = new World();
  w.configure({ model: MODEL });
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const api = await fakeApi(async (req) => {
    if (firstMessage(req).includes(tag)) {
      const n = stepsDone(req);
      if (n < 2) return bash(`c${n}`, `echo step ${n}`);
      await held; // the third call hangs until the sub-agent is killed
      return text("never seen");
    }
    return afterTool(req) ? text("parent done") : bash("p1", freeholdCmd(`child task ${tag}`));
  });
  const parent = startRun(w, ["-p", "the parent task"], { ANTHROPIC_BASE_URL: api.url });
  try {
    await until("the sub-agent's third model call", () => requestsFor(api, tag).length >= 3);
    for (const pid of await waitPids(tag, (n) => n >= 1, "the sub-agent is running")) process.kill(pid, "SIGKILL");
    const r = await parent.done;
    assert.equal(r.code, 0, r.stderr);
    // The meter that comes with the killed command's result.
    const m = meters(r.stderr)[0];
    assert.ok(m, r.stderr);
    const tol = 0.00015; // the meter shows 4 decimals
    assert.ok(Math.abs(m.sub - 2 * c) < tol, `sub-agent cost ${m.sub} ≈ its two finished steps, 2 × ${c}`);
    assert.ok(Math.abs(m.cost - 3 * c) < tol, `session cost ${m.cost} ≈ own ${c} + 2 × ${c}`);
  } finally {
    release();
    try {
      process.kill(parent.pid, "SIGKILL");
    } catch {
      // already gone
    }
    await waitGone(tag);
    await api.close();
  }
});

test("subagent-budgets: a sub-agent's own --max-cost covers it and its sub-agents", { timeout: 90_000 }, async () => {
  const c = await oneCallCost();
  const w = new World();
  w.configure({ model: MODEL });
  const childErr = path.join(w.cwd, "child.err");
  const childExit = path.join(w.cwd, "child.exit");
  const api = await fakeApi((req) => {
    const first = firstMessage(req);
    // The grandchild: one command, then an answer (two calls).
    if (first.includes("bottom-task")) return afterTool(req) ? text("grandchild done") : bash("g1", "echo working");
    // The child: starts the grandchild, then would answer.
    if (first.includes("middle-task")) return afterTool(req) ? text("child done") : bash("c1", freeholdCmd("bottom-task"));
    return afterTool(req)
      ? text("parent done")
      : bash("p1", `${freeholdCmd("middle-task")} --max-cost ${usd(2.5 * c)} 2>${sh(childErr)}; echo $? >${sh(childExit)}`);
  });
  try {
    const r = await w.run(["-p", "the parent task"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 80_000 });
    assert.equal(r.code, 0, r.stderr);
    // Child 1 call + grandchild 2 calls = 3 × c, past the child's 2.5 × c: its second call never happens.
    assert.equal(requestsFor(api, "bottom-task").length, 2, "the grandchild ran within the child's budget");
    assert.equal(requestsFor(api, "middle-task").length, 1, "the child stopped after its first call");
    assert.match(read(childErr), /stopped: max_cost_usd \(\$[\d.]+\) reached/, read(childErr));
    assert.equal(read(childExit).trim(), "1");
  } finally {
    await api.close();
  }
});

test("subagent-budgets: a sub-agent gets the smaller of its own limit and what is left above it, checked live", { timeout: 120_000 }, async () => {
  const c = await oneCallCost();
  /** A parent with `parentMax` runs a child with `childMax` that would run four commands and then answer. */
  async function runCase(parentMax: number, childMax: number) {
    const w = new World();
    w.configure({ model: MODEL });
    const childErr = path.join(w.cwd, "child.err");
    const api = await fakeApi((req) => {
      if (firstMessage(req).includes("child-task")) return stepsDone(req) < 4 ? bash(`c${stepsDone(req)}`, "echo working") : text("child done");
      return afterTool(req) ? text("parent done") : bash("p1", `${freeholdCmd("child-task")} --max-cost ${usd(childMax)} 2>${sh(childErr)}`);
    });
    try {
      const r = await w.run(["-p", "the parent task", "--max-cost", usd(parentMax)], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 50_000 });
      return { r, childCalls: requestsFor(api, "child-task").length, childErr: read(childErr), parentCalls: api.requests.length - requestsFor(api, "child-task").length };
    } finally {
      await api.close();
    }
  }

  // Its own limit is the smaller: 1.5 × c allows two calls; the 3.5 × c left above would allow four.
  const own = await runCase(4.5 * c, 1.5 * c);
  assert.equal(own.childCalls, 2, own.r.stderr);
  assert.match(own.childErr, /stopped: max_cost_usd \(\$[\d.]+\) reached/, own.childErr);
  assert.equal(own.r.code, 0, own.r.stderr);
  assert.equal(own.parentCalls, 2, "the parent still had budget left to answer");

  // What is left above is the smaller: the parent's 2.5 × c covers its own call and two of the
  // child's, though the child's own 3.5 × c would allow three. The child started with 1.5 × c left
  // and was stopped mid-run, so the check is against live spend.
  const above = await runCase(2.5 * c, 3.5 * c);
  assert.equal(above.childCalls, 2, above.r.stderr);
  assert.match(above.childErr, /stopped: the parent session's max_cost_usd \(\$[\d.]+\) is used up/, above.childErr);
  assert.equal(above.parentCalls, 1, "the parent's tree used up its budget, so it made no further call");
  assert.match(above.r.stderr, /stopped: max_cost_usd \(\$[\d.]+\) reached/);
});

test("subagent-budgets: parallel sub-agents share one budget, going over by at most one step each", { timeout: 120_000 }, async () => {
  const c = await oneCallCost();
  const w = new World();
  w.configure({ model: MODEL });
  const budget = 6.5 * c;
  const api = await fakeApi(async (req) => {
    const first = firstMessage(req);
    if (first.includes("child-task")) {
      await pause(300); // keep both children's calls in flight together
      return bash(`c${stepsDone(req)}`, "echo working"); // they'd go on forever
    }
    return afterTool(req)
      ? text("parent done")
      : bash("p1", `${freeholdCmd("child-task-A")} & ${freeholdCmd("child-task-B")} & wait`);
  });
  try {
    const r = await w.run(["-p", "the parent task", "--max-cost", usd(budget)], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 110_000 });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /stopped: max_cost_usd \(\$[\d.]+\) reached/);
    const a = requestsFor(api, "child-task-A").length;
    const b = requestsFor(api, "child-task-B").length;
    assert.ok(a >= 1 && b >= 1, `both children ran: A ${a}, B ${b}`);
    const total = api.requests.length;
    // The budget was reached (7 calls) and overshot by at most one call per running child.
    assert.ok(total * c >= budget, `${total} calls reach the budget of ${budget / c} calls`);
    assert.ok(total * c <= budget + 2 * c, `${total} calls stay within the budget plus one step per child (A ${a}, B ${b})`);
  } finally {
    await api.close();
  }
});

/**
 * A three-level tree for killing the middle: the parent (headless, or a TUI)
 * starts a child, which starts a grandchild whose model call hangs.
 * The grandchild's stderr goes to `gcErr`.
 */
function treeModel(childTag: string, gcTag: string, gcErr: string, parentCall: () => Block[]) {
  let release: () => void = () => {};
  const held = new Promise<void>((r) => (release = r));
  const handler = async (req: any): Promise<Block[]> => {
    const first = firstMessage(req);
    if (first.includes(gcTag)) {
      await held;
      return text("grandchild done");
    }
    if (first.includes(childTag)) return afterTool(req) ? text("child done") : bash("c1", `${freeholdCmd(`grandchild task ${gcTag}`)} 2>${sh(gcErr)}`);
    return afterTool(req) ? text("parent done") : parentCall();
  };
  return { handler, release: () => release() };
}

test("subagent-process-groups: a command timeout kills the sub-agent, not its own sub-agent, which then stops itself", { timeout: 90_000 }, async () => {
  const childTag = uniqueTag("uat-pg-child");
  const gcTag = uniqueTag("uat-pg-grandchild");
  const w = new World();
  const gcErr = path.join(w.cwd, "grandchild.err");
  const TIMEOUT_S = 12;
  const tree = treeModel(childTag, gcTag, gcErr, () => bashTimeout("p1", freeholdCmd(`child task ${childTag}`), TIMEOUT_S));
  let grandchildRunningAtTimeout = false;
  const api = await fakeApi(async (req) => {
    if (!firstMessage(req).includes(childTag) && !firstMessage(req).includes(gcTag) && afterTool(req)) {
      grandchildRunningAtTimeout = requestsFor(api, gcTag).length > 0;
    }
    return tree.handler(req);
  });
  const parent = startRun(w, ["-p", "the parent task"], { ANTHROPIC_BASE_URL: api.url });
  try {
    const r = await parent.done;
    assert.equal(r.code, 0, r.stderr);
    const result = toolResult(api.requests.at(-1));
    assert.match(result, new RegExp(`killed after ${TIMEOUT_S}s timeout`), result);
    assert.ok(grandchildRunningAtTimeout, "the grandchild was in its model call when the timeout fired");
    await waitPids(childTag, (n) => n === 0, "the timed-out sub-agent is gone");
    await waitGone(gcTag); // the grandchild exits on its own within a few seconds
    assert.match(read(gcErr), /parent process is gone; stopping/, `the grandchild stopped itself instead of being killed:\n${read(gcErr)}`);
  } finally {
    tree.release();
    await waitGone(childTag);
    await waitGone(gcTag);
    await api.close();
  }
});

test("subagent-process-groups: Esc kills the sub-agent, not its own sub-agent, which then stops itself", { skip: noPty, timeout: 120_000 }, async () => {
  const childTag = uniqueTag("uat-pg-child");
  const gcTag = uniqueTag("uat-pg-grandchild");
  const w = new World();
  const gcErr = path.join(w.cwd, "grandchild.err");
  const tree = treeModel(childTag, gcTag, gcErr, () => bash("p1", freeholdCmd(`child task ${childTag}`)));
  const api = await fakeApi(tree.handler);
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("start the child");
    await until("the grandchild's model call", () => requestsFor(api, gcTag).length > 0, 60_000);
    await waitPids(childTag, (n) => n >= 1, "the sub-agent is running");
    t.send("\x1b");
    await waitPids(childTag, (n) => n === 0, "the sub-agent is gone after Esc");
    await waitGone(gcTag); // the grandchild exits on its own within a few seconds
    assert.match(read(gcErr), /parent process is gone; stopping/, `the grandchild stopped itself instead of being killed:\n${read(gcErr)}`);
    assert.equal(await t.quit(), 0);
  } finally {
    tree.release();
    await t.kill();
    await waitGone(childTag);
    await waitGone(gcTag);
    await api.close();
  }
});
