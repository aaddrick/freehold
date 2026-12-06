import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpHome } from "./helpers.js";
import { fakeApi } from "../uat/harness/fake-api.js";

const home = tmpHome();
const { parseAgentFile, planExtensions, agentExtensionSummary, extensionStatus } = await import("../src/agents.js");
const { parseFrontMatter } = await import("../src/skills.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession } = await import("../src/session.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../node_modules/.bin/tsx");
const cli = path.resolve(here, "../src/cli.tsx");
const mcpServer = path.join(here, "../uat/harness/mcp-server.ts");

function agentFile(dir: string, name: string, front: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${name} agent\n${front}\n---\nBe ${name}.\n`);
  return file;
}

test("front matter: mcp as bool, comma list, [list] or YAML list; hooks as bool", () => {
  const dir = fs.mkdtempSync(path.join(home, "defs-"));
  assert.deepEqual(parseFrontMatter("---\nmcp:\n  - github\n  - \"docs\"\nhooks: false\n---\nbody").data, { mcp: "github, docs", hooks: "false" });
  const cases: [string, boolean | string[], boolean][] = [
    ["", true, true],
    ["mcp: true\nhooks: yes", true, true],
    ["mcp: false\nhooks: off", false, false],
    ["mcp: github, docs", ["github", "docs"], true],
    ["mcp: [github]\nhooks: no", ["github"], false],
    ["mcp:\n  - github\n  - docs\nhooks: true", ["github", "docs"], true],
    ["mcp: []", [], true],
  ];
  for (const [i, [front, mcp, hooks]] of cases.entries()) {
    const d = parseAgentFile(agentFile(dir, `a${i}`, front));
    assert.deepEqual(d.mcp, mcp, front);
    assert.equal(d.hooks, hooks, front);
    assert.equal(d.prompt, `Be a${i}.`);
  }
  const at = (i: number) => parseAgentFile(path.join(dir, `a${i}.md`));
  assert.equal(agentExtensionSummary(at(0)), "", "defaults aren't shown");
  assert.equal(agentExtensionSummary(at(2)), "mcp: off · hooks: off");
  assert.equal(agentExtensionSummary(at(3)), "mcp: github, docs");
  assert.equal(agentExtensionSummary(at(6)), "mcp: off");
});

test("flags beat the definition; the definition narrows the config", () => {
  const dir = fs.mkdtempSync(path.join(home, "defs-"));
  const config = { mcp_servers: { github: { command: "a" }, docs: { command: "b" } }, hooks: { Stop: [{ command: "true" }] } };
  const all = parseAgentFile(agentFile(dir, "all", ""));
  const gh = parseAgentFile(agentFile(dir, "gh", "mcp: github, nope"));
  const none = parseAgentFile(agentFile(dir, "none", "mcp: false\nhooks: false"));

  // No definition, or a default one: everything on.
  for (const def of [undefined, all]) {
    const p = planExtensions(def, config);
    assert.deepEqual(Object.keys(p.servers), ["github", "docs"]);
    assert.equal(p.mcp, true);
    assert.equal(p.hooks, true);
    assert.equal(p.mcpWhy + p.hooksWhy, "");
  }
  // A list starts only those; unknown names are reported, not fatal.
  const p = planExtensions(gh, config);
  assert.deepEqual(Object.keys(p.servers), ["github"]);
  assert.deepEqual(p.missing, ["nope"]);
  assert.equal(p.hooks, true);
  assert.equal(p.mcpWhy, "agent gh: mcp: github, nope");
  // false turns them off.
  const off = planExtensions(none, config);
  assert.deepEqual(off.servers, {});
  assert.equal(off.mcp, false);
  assert.equal(off.hooks, false);
  assert.equal(off.hooksWhy, "agent none: hooks: false");
  // Flags win over a definition that wants them.
  for (const def of [undefined, all, gh, none]) {
    const f = planExtensions(def, config, { noMcp: true, noHooks: true });
    assert.deepEqual(f.servers, {});
    assert.deepEqual(f.missing, []);
    assert.equal(f.mcp, false);
    assert.equal(f.hooks, false);
    assert.equal(f.mcpWhy, "--no-mcp");
    assert.equal(f.hooksWhy, "--no-hooks");
  }
  // One flag leaves the other setting to the definition.
  assert.equal(planExtensions(gh, config, { noHooks: true }).servers.github !== undefined, true);
  assert.equal(planExtensions(none, config, { noMcp: true }).hooksWhy, "agent none: hooks: false");

  // /status text.
  assert.deepEqual(extensionStatus(off, [], 1), { mcp: "off (agent none: mcp: false)", hooks: "off (agent none: hooks: false)" });
  assert.deepEqual(extensionStatus(p, [{ name: "github", state: "connected", tools: ["a", "b"] }], 1), {
    mcp: "1/1 connected: github (2 tools) (agent gh: mcp: github, nope) · not configured: nope",
    hooks: "on (1 configured)",
  });
  assert.deepEqual(extensionStatus(planExtensions(undefined, { mcp_servers: {}, hooks: {} }), [], 0), { mcp: "none started", hooks: "none configured" });
});

function run(args: string[], env: Record<string, string>, cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(tsx, [cli, ...args], { cwd, env: { ...process.env, ...env }, timeout: 60_000 }, (err, stdout, stderr) =>
      resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr }),
    );
  });
}

test("end to end: a sub-agent definition with mcp: <one server> starts only that server; flags win", { timeout: 120_000 }, async () => {
  const proj = fs.realpathSync(fs.mkdtempSync(path.join(home, "proj-")));
  const agents = path.join(proj, ".freehold", "agents");
  agentFile(agents, "calconly", "mcp: calc");
  agentFile(agents, "listy", "mcp:\n  - calc\n  - nope\nhooks: false");
  const marker = path.join(proj, "hook-ran");
  fs.writeFileSync(
    path.join(home, "config.json"),
    JSON.stringify({
      mcp_servers: { calc: { command: tsx, args: [mcpServer] }, other: { command: tsx, args: [mcpServer] } },
      hooks: { UserPromptSubmit: [{ command: `touch "${marker}"` }] },
    }),
  );
  const parent = createSession(proj, DEFAULT_CONFIG.model);
  const api = await fakeApi(() => [{ type: "text", text: "ok" }]);
  const tools = () => (api.requests.at(-1).tools ?? []).map((t: any) => t.name).sort();
  try {
    // Run as a sub-agent: hooks stay on by default there.
    const env = {
      ANTHROPIC_BASE_URL: api.url,
      ANTHROPIC_API_KEY: "test",
      HOME: fs.mkdtempSync(path.join(home, "user-")),
      FREEHOLD_HOME: home,
      FREEHOLD_PARENT_SESSION: parent.id,
      FREEHOLD_DEPTH: "1",
    };
    let r = await run(["-p", "--agent", "calconly", "go"], env, proj);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(tools(), ["bash", "mcp__calc__add", "mcp__calc__fail"]);
    assert.ok(fs.existsSync(marker), "hooks run in sub-agents by default");

    fs.rmSync(marker);
    r = await run(["-p", "--agent", "calconly", "--no-mcp", "--no-hooks", "go"], env, proj);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(tools(), ["bash"]);
    assert.ok(!fs.existsSync(marker), "--no-hooks wins");

    r = await run(["-p", "--agent", "listy", "go"], env, proj);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(tools(), ["bash", "mcp__calc__add", "mcp__calc__fail"]);
    assert.match(r.stderr, /agent listy wants MCP servers that aren't configured: nope/);
    assert.ok(!fs.existsSync(marker), "hooks: false in the definition");

    const list = await run(["agents"], { ...env, FREEHOLD_PARENT_SESSION: "", FREEHOLD_DEPTH: "" }, proj);
    assert.match(list.stdout, /^calconly — calconly agent\n {2}\S+calconly\.md\n {2}mcp: calc$/m);
    assert.match(list.stdout, /listy\.md\n {2}mcp: calc, nope · hooks: off$/m);
  } finally {
    await api.close();
  }
});
