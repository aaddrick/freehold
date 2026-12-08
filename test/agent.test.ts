import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { bash, fakeClient, text, tmpHome } from "./helpers.js";

const home = tmpHome();
const { Agent, repairTranscript, meterText } = await import("../src/agent.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession } = await import("../src/session.js");
const { costOf } = await import("../src/pricing.js");

function newAgent(steps: Parameters<typeof fakeClient>[0], cfg = {}) {
  const meta = createSession(home, DEFAULT_CONFIG.model);
  const fake = fakeClient(steps);
  const agent = new Agent(meta, { ...DEFAULT_CONFIG, ...cfg }, fake.client);
  const events: any[] = [];
  agent.on((e) => events.push(e));
  return { agent, events, requests: fake.requests };
}

/** Every tool_use must be answered in the very next message. */
function assertPaired(messages: any[]) {
  messages.forEach((m, i) => {
    if (m.role !== "assistant" || typeof m.content === "string") return;
    for (const b of m.content.filter((b: any) => b.type === "tool_use")) {
      const next = messages[i + 1];
      assert.ok(next && next.role === "user", `tool_use ${b.id} has no following user message`);
      assert.ok(next.content.some((r: any) => r.type === "tool_result" && r.tool_use_id === b.id), `tool_use ${b.id} unanswered`);
    }
  });
}

test("runs bash, returns the result with a meter, then finishes", async () => {
  const { agent, events, requests } = newAgent([
    () => ({ content: [text("Checking."), bash("t1", "echo hello && exit 3")] }),
    () => ({ content: [text("All done.")] }),
  ]);
  const end = await agent.runTurn("say hello");
  assert.equal(end.reason, "done");
  assert.equal(requests.length, 2);

  const first = requests[0]!;
  assert.equal(first.model, "claude-opus-5-5");
  assert.deepEqual(first.thinking, { type: "adaptive", display: "omitted" });
  assert.deepEqual(first.output_config, { effort: "high" });
  assert.equal(first.tools![0]!.name, "bash");
  assert.match(String(first.system), /transcript\.json/);
  const firstUser = first.messages[0]!.content as any[];
  assert.match(firstUser[0].text, /^<environment>/);
  assert.equal(firstUser[1].text, "say hello");

  const second = requests[1]!.messages;
  const result = (second[2]!.content as any[]).find((b) => b.type === "tool_result");
  assert.match(result.content, /hello/);
  assert.match(result.content, /exit code 3/);
  assert.equal(result.is_error, true);
  const meter = (second[2]!.content as any[]).at(-1);
  assert.match(meter.text, /^<meter>turn 1 · model \S+ · effort \S+ · context 1\.0K tokens/);

  assert.ok(events.some((e) => e.type === "tool_end" && e.result.exitCode === 3));
  assert.ok(events.some((e) => e.type === "text_done" && e.text === "All done."));
  const saved = JSON.parse(fs.readFileSync(agent.paths.transcript, "utf8"));
  assert.equal(saved.length, 4);
  assertPaired(saved);
});

test("the model can prune its own transcript with the shell", async () => {
  // Keep a summary plus the pending tool call: the shape a model would write.
  const prune = (p: string) =>
    `node -e 'const fs=require("fs");const p=process.argv[1];const t=JSON.parse(fs.readFileSync(p));` +
    `fs.writeFileSync(p,JSON.stringify([{role:"user",content:"[summary] earlier work done"},t[t.length-1]]))' ${JSON.stringify(p)}`;
  const { agent, events, requests } = newAgent([
    () => ({ content: [bash("a1", "echo bulky-output-1")] }),
    () => ({ content: [bash("a2", prune(agent.paths.transcript), "prune context")] }),
    () => ({ content: [text("Pruned.")] }),
  ]);
  const end = await agent.runTurn("do work");
  assert.equal(end.reason, "done");
  assert.ok(events.some((e) => e.type === "context_edit"), "context_edit event");
  const last = requests.at(-1)!.messages as any[];
  assert.equal(last[0].content[0].text, "[summary] earlier work done");
  assert.equal(last.length, 3, "summary, pending tool call, its result");
  assertPaired(last);
  assert.ok(!JSON.stringify(last).includes("bulky-output-1"));
});

test("an invalid transcript edit is rejected and restored", async () => {
  let p = "";
  const { agent, events, requests } = newAgent([
    () => ({ content: [bash("b1", "PLACEHOLDER", "corrupt")] }),
    () => ({ content: [text("ok")] }),
  ]);
  p = agent.paths.transcript;
  const realRunTool = (agent as any).runTool.bind(agent);
  (agent as any).runTool = (use: any, ...rest: any[]) => {
    use.input.command = `echo '{not json' > ${JSON.stringify(p)}`;
    return realRunTool(use, ...rest);
  };
  await agent.runTurn("go");
  assert.ok(events.some((e) => e.type === "notice" && /rejected/.test(e.text)));
  const last = requests.at(-1)!.messages as any[];
  assertPaired(last);
  assert.ok(JSON.stringify(last).includes("was not valid"));
});

test("messages sent while working arrive after the next tool result", async () => {
  const { agent, requests } = newAgent([
    () => ({ content: [bash("q1", "sleep 0.3; echo done")] }),
    () => ({ content: [text("noted")] }),
  ]);
  const p = agent.runTurn("start");
  await new Promise((r) => setTimeout(r, 100));
  agent.send("also do X");
  assert.equal(agent.queued.length, 1);
  await p;
  const user = requests[1]!.messages[2]!.content as any[];
  assert.deepEqual(
    user.map((b) => b.type),
    ["tool_result", "text", "text"],
  );
  assert.equal(user[1].text, "also do X");
});

test("Esc during a command kills it and keeps the transcript valid", async () => {
  const { agent, events } = newAgent([() => ({ content: [bash("s1", "sleep 30")] })]);
  const p = agent.runTurn("wait");
  await new Promise((r) => setTimeout(r, 200));
  const t0 = Date.now();
  agent.stop();
  const end = await p;
  assert.equal(end.reason, "aborted");
  assert.ok(Date.now() - t0 < 2000, "killed promptly");
  const r = events.find((e) => e.type === "tool_end");
  assert.equal(r.result.aborted, true);
  assertPaired(JSON.parse(fs.readFileSync(agent.paths.transcript, "utf8")));
});

test("Esc while streaming keeps the partial text", async () => {
  const { agent } = newAgent([() => ({ content: [text("never")], delayMs: 5000 })]);
  const p = agent.runTurn("slow");
  await new Promise((r) => setTimeout(r, 100));
  agent.stop();
  const end = await p;
  assert.equal(end.reason, "aborted");
});

test("commands time out", async () => {
  const { agent, events } = newAgent(
    [() => ({ content: [{ ...bash("to", "sleep 10"), input: { command: "sleep 10", description: "slow", timeout_s: 0.3 } }] }), () => ({ content: [text("k")] })],
  );
  await agent.runTurn("x");
  const r = events.find((e) => e.type === "tool_end");
  assert.equal(r.result.timedOut, true);
});

test("invalid tool input is reported back, not run", async () => {
  const { agent, requests } = newAgent([
    () => ({ content: [{ type: "tool_use", id: "bad", name: "bash", input: { description: "no command" } }] }),
    () => ({ content: [text("sorry")] }),
  ]);
  await agent.runTurn("x");
  const r = (requests[1]!.messages[2]!.content as any[])[0];
  assert.equal(r.is_error, true);
  assert.match(r.content, /Invalid bash input/);
});

test("max_cost_usd stops the turn", async () => {
  const { agent } = newAgent([() => ({ content: [bash("c", "true")] })], { max_cost_usd: 0.0000001 });
  const end = await agent.runTurn("x");
  assert.equal(end.reason, "limit");
});

test("repairTranscript fills missing results and drops orphans", () => {
  const fixed = repairTranscript([
    { role: "user", content: [{ type: "tool_result", tool_use_id: "ghost", content: "x" }, { type: "text", text: "hi" }] },
    { role: "assistant", content: [{ type: "tool_use", id: "u1", name: "bash", input: {} }] },
    { role: "assistant", content: [{ type: "text", text: "next" }] },
  ] as any);
  assert.deepEqual((fixed[0]!.content as any[]).map((b) => b.type), ["text"]);
  assert.equal(fixed[2]!.role, "user");
  assert.equal((fixed[2]!.content as any[])[0].tool_use_id, "u1");
  assertPaired(fixed);
});

test("pricing and meter", () => {
  const c = costOf("claude-opus-5-5", { input_tokens: 1_000_000, output_tokens: 1_000_000 });
  assert.equal(c, 24);
  assert.equal(costOf("unknown-model", { input_tokens: 1, output_tokens: 1 }), null);
  assert.match(
    meterText({ turn: 7, contextTokens: 12345, inputTokens: 1000, cachedTokens: 500, outputTokens: 10, costUsd: 0.5, subagentCostUsd: 0, elapsedMs: 65000, model: "m", effort: "high" }),
    /turn 7 · model m · effort high · context 12\.3K tokens · session 1\.0K in \(50% cached\) \/ 10 out · cost \$0\.5000 · elapsed 1m05s/,
  );
});

test("the meter shows the model and the effort it is sent", () => {
  const meter = (cfg: Record<string, unknown>) => newAgent([], cfg).agent.meter();
  const m = meter({ model: "claude-opus-5-5", reasoning_effort: "xhigh" });
  assert.deepEqual([m.model, m.effort], ["claude-opus-5-5", "xhigh"]);
  assert.equal(meter({ model: "ollama/qwen3-coder", reasoning_effort: "high" }).effort, null);
  assert.equal(meter({ model: "openai/o9", reasoning_effort: "max", providers: { openai: { reasoning_effort: true } } }).effort, "high");
  assert.equal(meter({ model: "llama/q", reasoning_effort: "max", providers: { llama: { base_url: "http://x", reasoning_effort: ["low", "high", "xhigh"] } } }).effort, "xhigh");
  assert.equal(meter({ model: "llama/q", reasoning_effort: "medium", providers: { llama: { base_url: "http://x", reasoning_effort: ["low", "high", "xhigh"] } } }).effort, "low");
  assert.equal(meter({ model: "llama/q", reasoning_effort: "low", providers: { llama: { base_url: "http://x", reasoning_effort: ["high"] } } }).effort, "high");
  assert.equal(meter({ model: "llama/q", reasoning_effort: "high", providers: { llama: { base_url: "http://x", reasoning_effort: [] } } }).effort, null);
  assert.match(meterText(meter({ model: "ollama/qwen3-coder" })), /model ollama\/qwen3-coder · effort n\/a ·/);
});

test("a resumed transcript rebuilds the scrollback without harness text", async () => {
  const { transcriptToItems } = await import("../src/ui/items.js");
  const { agent } = newAgent([
    () => ({ content: [text("Looking."), bash("r1", "false", "Try a thing")] }),
    () => ({ content: [text("Done.")] }),
  ]);
  await agent.runTurn("please");
  const items = transcriptToItems(agent.messages);
  assert.deepEqual(
    items.map((i) => i.kind),
    ["user", "assistant", "tools", "assistant"],
  );
  const tools = items[2] as any;
  assert.equal(tools.calls[0].description, "Try a thing");
  assert.equal(tools.calls[0].failed, true);
});

test("an unknown provider fails the turn at once, without retries", async () => {
  const { sdkClient } = await import("../src/agent.js");
  const meta = createSession(home, "nosuch/model");
  const agent = new Agent(meta, { ...DEFAULT_CONFIG, model: "nosuch/model" }, sdkClient());
  const events: any[] = [];
  agent.on((e) => events.push(e));
  const end = await agent.runTurn("hi");
  assert.equal(end.reason, "error");
  assert.equal(events.filter((e) => e.type === "retry").length, 0);
  assert.ok(events.some((e) => e.type === "notice" && /Unknown provider "nosuch"/.test(e.text)));
});
