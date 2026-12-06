import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { tmpHome } from "./helpers.js";
import { fakeOpenAI } from "./fixtures/fake-openai.js";

const home = tmpHome();
const { Agent, sdkClient } = await import("../src/agent.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession } = await import("../src/session.js");
const { costOf } = await import("../src/pricing.js");
const { allProviders, splitModel, toChatMessages, providerModels } = await import("../src/providers.js");

const tsx = path.resolve("node_modules/.bin/tsx");
const cli = path.resolve("src/cli.tsx");

function agentFor(url: string, model = "local/qwen", extra: object = {}) {
  const cfg = { ...DEFAULT_CONFIG, model, providers: { local: { base_url: url, api_key: "sk-test", price: { input: 1, output: 2, cache_read: 0.1 } } }, ...extra };
  const agent = new Agent(createSession(home, model), cfg, sdkClient(cfg.providers));
  const events: any[] = [];
  agent.on((e) => events.push(e));
  return { agent, events };
}

test("model ids: NAME/model picks a provider, plain ids stay Anthropic, unknown names fail clearly", () => {
  const p = allProviders({ local: { base_url: "http://x/v1", models: ["a", "b"] }, ollama: { base_url: "http://gpu:11434/v1" } });
  assert.equal(splitModel("claude-opus-5-5", p), null);
  assert.equal(splitModel("ollama/qwen3:30b", p)!.model, "qwen3:30b");
  assert.equal(splitModel("ollama/qwen3", p)!.provider.base_url, "http://gpu:11434/v1");
  assert.deepEqual(splitModel("ollama/qwen3", p)!.provider.price, { input: 0, output: 0 }, "user fields merge over the built-in");
  assert.equal(splitModel("openrouter/x/y", allProviders({ openrouter: { base_url: "u" } }))!.model, "x/y");
  assert.throws(() => splitModel("nope/x", p), /Unknown provider "nope".*openai, ollama, lmstudio, local/);
  assert.deepEqual(providerModels(p), ["local/a", "local/b"]);
  assert.equal(costOf("ollama/anything", { input_tokens: 5000, output_tokens: 5000 }), 0);
  assert.equal(costOf("openai/gpt-x", { input_tokens: 1, output_tokens: 1 }), null);
  assert.equal(costOf("local/m", { input_tokens: 1e6, output_tokens: 1e6, cache_read_input_tokens: 1e6 }, { local: { base_url: "u", price: { input: 1, output: 2, cache_read: 0.5 } } }), 3.5);
});

test("transcript translation: tool calls, tool results, images, thinking dropped", () => {
  const msgs = toChatMessages({
    model: "m",
    max_tokens: 1,
    system: "SYS",
    messages: [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hmm", signature: "s" },
          { type: "text", text: "Running." },
          { type: "tool_use", id: "t1", name: "bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "out" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } }], is_error: true },
          { type: "text", text: "<meter>" },
        ],
      },
    ],
  } as any);
  assert.deepEqual(msgs, [
    { role: "system", content: "SYS" },
    { role: "user", content: "hi" },
    { role: "assistant", content: "Running.", tool_calls: [{ id: "t1", type: "function", function: { name: "bash", arguments: '{"command":"ls"}' } }] },
    { role: "tool", tool_call_id: "t1", content: "[error] out\n[image]" },
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }, { type: "text", text: "<meter>" }] },
  ]);
});

test("a turn against an OpenAI-compatible server: streamed text, a chunked tool call, results, cost", async () => {
  const api = await fakeOpenAI((req) =>
    req.messages.some((m: any) => m.role === "tool")
      ? { text: ["All ", "done."] }
      : { text: ["Checking."], tools: [{ id: "call_1", name: "bash", args: ['{"command":"echo ', 'hi","description":"say hi"}'] }] },
  );
  try {
    const { agent, events } = agentFor(api.url);
    const end = await agent.runTurn("go");
    assert.equal(end.reason, "done", JSON.stringify(events.filter((e) => e.type === "notice" || e.type === "turn_end")));
    assert.equal(api.requests.length, 2);
    const first = api.requests[0];
    assert.equal(first.model, "qwen");
    assert.equal(first.stream, true);
    assert.equal(first.messages[0].role, "system");
    assert.deepEqual(first.tools.map((t: any) => t.function.name), ["bash"]);
    assert.equal(first.reasoning_effort, undefined);
    assert.equal(api.headers[0]!.authorization, "Bearer sk-test");
    const tool = api.requests[1].messages.find((m: any) => m.role === "tool");
    assert.equal(tool.tool_call_id, "call_1");
    assert.match(tool.content, /hi/);
    assert.deepEqual(events.filter((e) => e.type === "text_done").map((e) => e.text), ["Checking.", "All done."]);
    assert.ok(events.some((e) => e.type === "tool_end" && e.result.exitCode === 0));
    const m = agent.meter();
    // Per call: 200 uncached + 800 cached input, 50 output.
    assert.equal(m.inputTokens, 2000);
    assert.equal(m.cachedTokens, 1600);
    assert.ok(Math.abs(m.costUsd! - 2 * (200 * 1 + 800 * 0.1 + 50 * 2) / 1e6) < 1e-12);
    // The transcript stays in Messages API shape.
    const saved = JSON.parse(fs.readFileSync(agent.paths.transcript, "utf8"));
    assert.deepEqual(saved[1].content[1], { type: "tool_use", id: "call_1", name: "bash", input: { command: "echo hi", description: "say hi" } });
  } finally {
    await api.close();
  }
});

test("reasoning: shown only with show_thinking, never stored; reasoning_effort only when enabled", async () => {
  const api = await fakeOpenAI(() => ({ reasoning: ["think"], text: ["ok"] }));
  try {
    const shown = agentFor(api.url, "local/r", { show_thinking: true, reasoning_effort: "max", providers: { local: { base_url: api.url, reasoning_effort: true } } });
    await shown.agent.runTurn("go");
    assert.deepEqual(shown.events.filter((e) => e.type === "thinking_delta").map((e) => e.text), ["think"]);
    assert.equal(api.requests[0].reasoning_effort, "high");
    const saved = JSON.parse(fs.readFileSync(shown.agent.paths.transcript, "utf8"));
    assert.deepEqual(saved[1].content, [{ type: "text", text: "ok" }]);
    const hidden = agentFor(api.url, "local/r");
    await hidden.agent.runTurn("go");
    assert.equal(hidden.events.filter((e) => e.type === "thinking_delta").length, 0);
  } finally {
    await api.close();
  }
});

test("errors: 4xx ends the turn with the server's message at once; 5xx is retried", async () => {
  let n = 0;
  const api = await fakeOpenAI((req) => {
    if (req.model === "bad") return { status: 404, body: JSON.stringify({ error: { message: "model 'bad' not found" } }) };
    return n++ === 0 ? { status: 503, body: "busy" } : { text: ["fine"] };
  });
  try {
    const bad = agentFor(api.url, "local/bad");
    const end = await bad.agent.runTurn("go");
    assert.equal(end.reason, "error");
    assert.match(end.error!, /404 model 'bad' not found/);
    assert.equal(api.requests.length, 1, "not retried");
    const flaky = agentFor(api.url, "local/ok");
    assert.equal((await flaky.agent.runTurn("go")).reason, "done");
    assert.equal(n, 2);
  } finally {
    await api.close();
  }
});

test("a missing API key is reported without calling the server", async () => {
  const api = await fakeOpenAI(() => ({ text: ["ok"] }));
  try {
    const cfg = { ...DEFAULT_CONFIG, model: "local/x", providers: { local: { base_url: api.url, api_key_env: "FREEHOLD_TEST_UNSET_KEY" } } };
    const agent = new Agent(createSession(home, cfg.model), cfg, sdkClient(cfg.providers));
    const end = await agent.runTurn("go");
    assert.equal(end.reason, "error");
    assert.match(end.error!, /FREEHOLD_TEST_UNSET_KEY is not set/);
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
  }
});

test("end to end: freehold -p -m NAME/model uses the configured provider", { timeout: 60_000 }, async () => {
  const api = await fakeOpenAI(() => ({ text: ["hello from local"] }));
  const fh = fs.mkdtempSync(path.join(home, "cli-"));
  fs.writeFileSync(path.join(fh, "config.json"), JSON.stringify({ providers: { local: { base_url: api.url, price: { input: 0, output: 0 } } } }));
  try {
    const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(tsx, [cli, "-p", "-m", "local/tiny", "hi"], { cwd: fh, env: { ...process.env, FREEHOLD_HOME: fh, ANTHROPIC_API_KEY: "" }, timeout: 50_000 }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr }),
      ),
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "hello from local");
    assert.equal(api.requests[0].model, "tiny");
  } finally {
    await api.close();
  }
});
