import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bash, fakeClient, text, tmpHome } from "./helpers.js";

const home = tmpHome();
const { Agent } = await import("../src/agent.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession, environmentContext } = await import("../src/session.js");
const { Hooks } = await import("../src/hooks.js");
const { McpManager, mcpToolName } = await import("../src/mcp.js");
const { discoverSkills, parseFrontMatter, skillInvocation } = await import("../src/skills.js");
const { DoublePress } = await import("../src/ui/keys.js");
const { statusLine, mcpSummary } = await import("../src/ui/startup.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../node_modules/.bin/tsx");

function newAgent(steps: Parameters<typeof fakeClient>[0], cfg: Record<string, unknown> = {}, ext = {}, cwd = home) {
  const meta = createSession(cwd, DEFAULT_CONFIG.model);
  const fake = fakeClient(steps);
  const config = { ...DEFAULT_CONFIG, ...cfg };
  const agent = new Agent(meta, config, fake.client, ext);
  const events: any[] = [];
  agent.on((e) => events.push(e));
  return { agent, events, requests: fake.requests };
}

const toolResults = (agent: any) => agent.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "tool_result") : []));

test("double press within the window fires, slower presses don't", () => {
  const d = new DoublePress(1000);
  assert.equal(d.press(0), false);
  assert.equal(d.press(1500), false);
  assert.equal(d.press(2000), true);
  assert.equal(d.press(2100), false, "the pair resets after firing");
});

test("PreToolUse hook (exit 2) blocks the call and tells the model why", async () => {
  const marker = path.join(home, "ran.txt");
  const { agent, events } = newAgent(
    [() => ({ content: [bash("t1", `touch ${marker}`)] }), () => ({ content: [text("ok")] })],
    { hooks: { PreToolUse: [{ matcher: "bash", command: `grep -q touch && { echo "no touching" >&2; exit 2; }; exit 0` }] } },
  );
  await agent.runTurn("go");
  assert.equal(fs.existsSync(marker), false);
  const [r] = toolResults(agent);
  assert.equal(r.is_error, true);
  assert.match(r.content, /no touching/);
  assert.ok(events.some((e) => e.type === "notice" && /blocked/.test(e.text)));
});

test("a non-matching PreToolUse matcher does nothing; PostToolUse adds feedback", async () => {
  const { agent } = newAgent([() => ({ content: [bash("t1", "echo hi")] }), () => ({ content: [text("ok")] })], {
    hooks: {
      PreToolUse: [{ matcher: "mcp__.*", command: "exit 2" }],
      PostToolUse: [{ matcher: "bash", hooks: [{ type: "command", command: `grep -q '"output":"hi' && echo '{"decision":"block","reason":"lint failed"}'` }] }],
    },
  });
  await agent.runTurn("go");
  const [r] = toolResults(agent);
  const all = JSON.stringify(r.content);
  assert.match(all, /hi/);
  assert.match(all, /lint failed/);
});

test("UserPromptSubmit can add context or block; Stop can send the model back", async () => {
  const blocked = newAgent([() => ({ content: [text("never")] })], { hooks: { UserPromptSubmit: [{ command: "echo secret-detected >&2; exit 2" }] } });
  const end = await blocked.agent.runTurn("my password is hunter2");
  assert.equal(end.reason, "blocked");
  assert.equal(blocked.requests.length, 0);
  assert.equal(blocked.agent.messages.length, 0);

  const flag = path.join(home, "stop-once");
  const { agent, requests } = newAgent([() => ({ content: [text("first")] }), () => ({ content: [text("second")] })], {
    hooks: {
      SessionStart: [{ command: "echo branch-is-main" }],
      UserPromptSubmit: [{ command: "echo today-is-tuesday" }],
      Stop: [{ command: `[ -e ${flag} ] && exit 0; touch ${flag}; echo "tests not run" >&2; exit 2` }],
    },
  });
  await agent.runTurn("hello");
  assert.equal(requests.length, 2);
  const first = JSON.stringify(agent.messages[0]);
  assert.match(first, /branch-is-main/);
  assert.match(first, /today-is-tuesday/);
  assert.match(JSON.stringify(agent.messages[2]), /tests not run/);
});

test("plain stdout from PostToolUse is not added to the result", async () => {
  const { agent } = newAgent([() => ({ content: [bash("t1", "echo hi")] }), () => ({ content: [text("ok")] })], {
    hooks: { PostToolUse: [{ command: "cat >/dev/null; echo logged" }] },
  });
  await agent.runTurn("go");
  assert.doesNotMatch(JSON.stringify(toolResults(agent)[0].content), /logged/);
});

test("hooks get the event JSON on stdin", async () => {
  const out = path.join(home, "payload.json");
  const hooks = new Hooks({ PreToolUse: [{ command: `cat > ${out}` }] });
  const r = await hooks.run("PreToolUse", { hook_event_name: "PreToolUse", session_id: "s", transcript_path: "/t", cwd: home, tool_name: "bash" }, { tool: "bash" });
  assert.equal(r.blocked, false);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).tool_name, "bash");
});

test("skills are discovered, listed for the model, and runnable", () => {
  process.env.HOME = fs.mkdtempSync(path.join(home, "user-")); // keep the real ~/.claude/skills out
  const proj = fs.mkdtempSync(path.join(home, "proj-"));
  const dir = path.join(proj, ".freehold", "skills", "release");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: release\ndescription: "Cut a release"\n---\nBump to $ARGUMENTS. Script: \${SKILL_DIR}/bump.sh\n`);
  const skills = discoverSkills(proj, proj);
  assert.equal(skills.length, 1);
  assert.equal(skills[0]!.description, "Cut a release");
  assert.match(environmentContext(proj), /<skills>[\s\S]*release: Cut a release/);
  const msg = skillInvocation(skills[0]!, "1.2.0");
  assert.match(msg, /Bump to 1\.2\.0/);
  assert.ok(msg.includes(`${dir}/bump.sh`));
  assert.deepEqual(parseFrontMatter("---\ndescription: >\n  two\n  lines\n---\nbody").data, { description: "two lines" });
});

test("MCP tools are offered to the model and called", { timeout: 30_000 }, async () => {
  const mcp = new McpManager({
    calc: { command: tsx, args: [path.join(here, "../uat/harness/mcp-server.ts")] },
    broken: { command: "/nonexistent/server" },
    crashy: { command: "bash", args: ["-c", "echo 'boom: missing API key' >&2; exit 1"] },
  });
  const seen: string[] = [];
  const status = await mcp.connect({ cwd: home, onProgress: (s) => seen.push(`${s.name}:${s.state}`) });
  try {
    assert.deepEqual(status.map((s) => [s.name, s.state]), [["broken", "failed"], ["calc", "connected"], ["crashy", "failed"]]);
    assert.deepEqual(seen.filter((x) => x.startsWith("calc")), ["calc:connecting", "calc:listing", "calc:connected"]);
    assert.equal(status[0]!.error, "command not found: /nonexistent/server");
    assert.match(status[2]!.error!, /boom: missing API key/, "a crashing server's stderr explains the failure");
    const add = mcpToolName("calc", "add");
    const { agent, requests } = newAgent(
      [
        () => ({ content: [{ type: "tool_use", id: "m1", name: add, input: { a: 2, b: 3 } }, { type: "tool_use", id: "m2", name: mcpToolName("calc", "fail"), input: {} }] }),
        () => ({ content: [text("5")] }),
      ],
      {},
      { mcp },
    );
    await agent.runTurn("add");
    const names = (requests[0] as any).tools.map((t: any) => t.name);
    assert.deepEqual(names, ["bash", "mcp__calc__add", "mcp__calc__fail"]);
    assert.match((requests[0] as any).system.map?.((b: any) => b.text).join("") ?? JSON.stringify(requests[0]!.system), /MCP servers \(calc\)/);
    const [r1, r2] = toolResults(agent);
    assert.deepEqual(r1.content, [{ type: "text", text: "5" }]);
    assert.equal(r1.is_error, false);
    assert.equal(r2.is_error, true);
  } finally {
    await mcp.close();
  }
});

test("startup status lines and the scrollback summary", () => {
  const o = { nameWidth: 6, frame: 0, now: 10_000, timeoutMs: 20_000, color: false };
  assert.equal(statusLine({ name: "calc", state: "connected", tools: ["a", "b"], ms: 250 }, o), "  ✓ calc    2 tools 0.3s");
  assert.match(statusLine({ name: "slow", state: "connecting", tools: [], ms: 0, startedAt: 9_000 }, o), /starting… 1\.0s$/);
  assert.match(statusLine({ name: "slow", state: "listing", tools: [], ms: 0, startedAt: 3_000 }, o), /listing tools… 7\.0s still waiting, gives up at 20\.0s/);
  assert.equal(
    mcpSummary([
      { name: "a", state: "connected", tools: ["x"], ms: 1 },
      { name: "b", state: "failed", error: "command not found: b", tools: [], ms: 1 },
      { name: "c", state: "disabled", tools: [], ms: 0 },
    ])?.text,
    "MCP: 1/2 servers connected, 1 tool\n✗ b: command not found: b\n/mcp for details",
  );
  assert.equal(mcpSummary([]), null);
});
