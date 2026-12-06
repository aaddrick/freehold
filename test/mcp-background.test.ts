// MCP servers connecting in the background: the first model call waits for
// them, Esc skips them, and the tool list is fixed after that first call.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeClient, text, tmpHome } from "./helpers.js";

const home = tmpHome();
const { Agent } = await import("../src/agent.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession } = await import("../src/session.js");
const { McpManager, mcpToolName } = await import("../src/mcp.js");
const { mcpProgress, mcpSummary, statusLine } = await import("../src/ui/startup.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../node_modules/.bin/tsx");
const server = (delayMs = 0) => ({ command: tsx, args: [path.join(here, "../uat/harness/mcp-server.ts")], env: { MCP_TEST_DELAY_MS: String(delayMs) } });

function agentFor(mcp: InstanceType<typeof McpManager>, meta = createSession(home, DEFAULT_CONFIG.model)) {
  const fake = fakeClient([() => ({ content: [text("ok")] })]);
  const agent = new Agent(meta, { ...DEFAULT_CONFIG }, fake.client, { mcp });
  const events: any[] = [];
  agent.on((e) => events.push(e));
  return { agent, events, requests: fake.requests, meta };
}
const toolNames = (req: any) => req.tools.map((t: any) => t.name);

test("the first model call waits for servers still connecting", { timeout: 30_000 }, async () => {
  const mcp = new McpManager({ fast: server(), slow: server(1500) });
  const connecting = mcp.connect({ cwd: home });
  try {
    assert.deepEqual(mcp.pending.map((s) => s.name), ["fast", "slow"], "servers are pending as soon as connect starts");
    assert.match(mcpProgress(mcp.status, Date.now())!, /^MCP 0\/2 · fast starting… \d\.\ds, slow starting…/);
    const { agent, events, requests } = agentFor(mcp);
    await agent.runTurn("hi");
    const wait = events.find((e) => e.type === "mcp_wait");
    assert.ok(wait, "the turn said it was waiting");
    assert.ok(wait.servers.includes("slow"));
    assert.ok(events.findIndex((e) => e.type === "mcp_wait") < events.findIndex((e) => e.type === "model_call"));
    assert.deepEqual(toolNames(requests[0]), ["bash", mcpToolName("fast", "add"), mcpToolName("fast", "fail"), mcpToolName("slow", "add"), mcpToolName("slow", "fail")]);
    assert.equal(mcp.frozen, true);
    assert.equal(agent.waitingForMcp, false);
    assert.equal(mcpProgress(mcp.status, Date.now()), null);
    await connecting;
  } finally {
    await mcp.close();
  }
});

test("skipping the wait leaves slow servers out, and the tool list stays fixed", { timeout: 30_000 }, async () => {
  const mcp = new McpManager({ fast: server(), slow: server(4000) });
  const connecting = mcp.connect({ cwd: home });
  try {
    await new Promise<void>((r) => {
      const off = mcp.subscribe((s) => s.name === "fast" && s.state === "connected" && (off(), r()));
    });
    const { agent, events, requests } = agentFor(mcp);
    agent.on((e) => {
      if (e.type === "mcp_wait") setTimeout(() => assert.equal(agent.skipMcpWait(), true), 50);
    });
    const end = await agent.runTurn("hi");
    assert.equal(end.reason, "done", "skipping sends the message rather than stopping the turn");
    assert.deepEqual(events.find((e) => e.type === "mcp_wait").servers, ["slow"]);
    assert.ok(events.some((e) => e.type === "notice" && /skipped slow/.test(e.text)));
    assert.deepEqual(toolNames(requests[0]), ["bash", mcpToolName("fast", "add"), mcpToolName("fast", "fail")]);
    assert.equal(mcp.status.find((s) => s.name === "slow")!.excluded, true);
    assert.match(mcpProgress(mcp.status, Date.now())!, /slow starting… .*\(skipped\)/);

    await connecting; // slow connects now, too late
    const slow = mcp.status.find((s) => s.name === "slow")!;
    assert.equal(slow.state, "connected");
    assert.equal(slow.excluded, true);
    assert.equal(mcp.owns(mcpToolName("slow", "add")), false);
    assert.match(statusLine(slow, { nameWidth: 4, frame: 0, now: Date.now(), timeoutMs: 20_000, color: false }), /not used this session/);
    assert.match(mcpSummary(mcp.status)!.text, /MCP: 1\/2 servers connected, 2 tools\n○ slow: connected after the tool list was fixed/);

    await agent.runTurn("again");
    assert.deepEqual(toolNames(requests[1]), toolNames(requests[0]), "a server that connects later is not added");
    assert.equal(events.filter((e) => e.type === "mcp_wait").length, 1);
    const sys = JSON.stringify(requests[1]!.system);
    assert.match(sys, /MCP servers \(fast\)/);
    assert.doesNotMatch(sys, /slow/);
  } finally {
    await mcp.close();
  }
});

test("stopping the turn while waiting leaves the tool list unfixed", { timeout: 30_000 }, async () => {
  const mcp = new McpManager({ slow: server(1500) });
  const connecting = mcp.connect({ cwd: home });
  try {
    const { agent, events, requests } = agentFor(mcp);
    agent.on((e) => e.type === "mcp_wait" && setTimeout(() => agent.stop(), 50));
    const end = await agent.runTurn("hi");
    assert.equal(end.reason, "aborted");
    assert.equal(requests.length, 0);
    assert.equal(mcp.frozen, false);
    await connecting;
    const again = agentFor(mcp);
    await again.agent.runTurn("hi");
    assert.ok(toolNames(again.requests[0]).includes(mcpToolName("slow", "add")));
    assert.equal(again.events.some((e) => e.type === "mcp_wait"), false, "nothing left to wait for");
  } finally {
    await mcp.close();
  }
});

test("a resumed session that used MCP tools waits for them before its first call", { timeout: 30_000 }, async () => {
  const meta = createSession(home, DEFAULT_CONFIG.model);
  const first = agentFor(new McpManager({}), meta);
  await first.agent.runTurn("start");
  // Pretend the earlier run called an MCP tool.
  const transcript = path.join(home, "sessions", meta.id, "transcript.json");
  const msgs = JSON.parse(fs.readFileSync(transcript, "utf8"));
  msgs.push(
    { role: "user", content: [{ type: "text", text: "add" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "m1", name: mcpToolName("slow", "add"), input: { a: 1, b: 2 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "m1", content: "3" }] },
    { role: "assistant", content: [{ type: "text", text: "3" }] },
  );
  fs.writeFileSync(transcript, JSON.stringify(msgs));

  const mcp = new McpManager({ slow: server(1000) });
  const connecting = mcp.connect({ cwd: home });
  try {
    const resumed = agentFor(mcp, meta);
    await resumed.agent.runTurn("again");
    assert.ok(resumed.events.some((e) => e.type === "mcp_wait"));
    assert.ok(toolNames(resumed.requests[0]).includes(mcpToolName("slow", "add")));
    await connecting;
  } finally {
    await mcp.close();
  }
});

test("servers that start after the list is fixed are left out", { timeout: 30_000 }, async () => {
  const mcp = new McpManager({ calc: server() });
  assert.deepEqual(mcp.freeze(), []);
  const status = await mcp.connect({ cwd: home });
  try {
    assert.equal(status[0]!.state, "connected");
    assert.equal(status[0]!.excluded, true);
    assert.deepEqual(mcp.tools(), []);
  } finally {
    await mcp.close();
  }
});

test("tool names are assigned over the servers in the session and can't change after the freeze", { timeout: 30_000 }, async () => {
  const messy = path.join(here, "fixtures/mcp-messy-server.ts");
  // "a__b" + "c" and "a" + "b__c" both make mcp__a__b__c: hashed only when both are in the session.
  const configs = (slowMs: number) => ({
    a__b: { command: tsx, args: [messy, "c"] },
    a: { command: tsx, args: [messy, "b__c"], env: { MCP_TEST_DELAY_MS: String(slowMs) } },
  });

  // Skipped server: no clash in the session, so the plain name is used, and it stays.
  const mcp = new McpManager(configs(3000));
  const connecting = mcp.connect({ cwd: home });
  try {
    const { agent, requests } = agentFor(mcp);
    agent.on((e) => e.type === "mcp_wait" && setTimeout(() => agent.skipMcpWait(), 50));
    await new Promise<void>((r) => {
      const off = mcp.subscribe((s) => s.name === "a__b" && s.state === "connected" && (off(), r()));
    });
    await agent.runTurn("hi");
    const before = toolNames(requests[0]);
    assert.ok(before.includes("mcp__a__b__c"));
    assert.ok(mcp.status.find((s) => s.name === "a__b")!.warnings?.length, "the messy server's schema warnings are kept");
    assert.match(mcpProgress(mcp.status, Date.now())!, /^MCP 1\/2 · ⚠ \d+ warnings · a starting…/);
    await connecting; // "a" connects now; its clashing name must not rename anything
    assert.deepEqual(["bash", ...mcp.tools().map((t) => t.name)], before);
    assert.deepEqual(mcp.describe("mcp__a__b__c"), { server: "a__b", tool: "c" });
    await agent.runTurn("again");
    assert.deepEqual(toolNames(requests[1]), before);
  } finally {
    await mcp.close();
  }

  // Both in the session: the clash is hashed on both sides, the same as a blocking start.
  const both = new McpManager(configs(500));
  const bg = both.connect({ cwd: home });
  try {
    const { agent, requests } = agentFor(both);
    await agent.runTurn("hi");
    const names = toolNames(requests[0]);
    assert.ok(!names.includes("mcp__a__b__c"));
    assert.equal(names.filter((n: string) => n.startsWith("mcp__a__b__c_")).length, 2);
    await bg;
    const blocking = new McpManager(configs(0));
    await blocking.connect({ cwd: home });
    try {
      assert.deepEqual(["bash", ...blocking.tools().map((t) => t.name)], names, "names depend only on the set of servers");
    } finally {
      await blocking.close();
    }
  } finally {
    await both.close();
  }
});
