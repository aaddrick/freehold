// Other model providers (OpenAI-compatible Chat Completions servers): choosing
// them, configuring them, and switching to them mid-session. The provider is
// fakeOpenAI; Anthropic models go to fakeApi.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, fakeOpenAI, noPty, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

const text = (t: string): Block[] => [{ type: "text", text: t }];

/** A Chat Completions model that runs one bash command, then answers with `reply`. */
const oneCommand = (command: string, reply = "final answer") => (req: any): Block[] => {
  const afterTool = req.messages.some((m: any) => m.role === "tool");
  return afterTool ? text(reply) : [{ type: "tool_use", id: `t${req.messages.length}`, name: "bash", input: { command, description: "run the command" } }];
};

/** All the text the model was sent in a request. */
const sentText = (req: any) => JSON.stringify(req.messages);

/** The meter the model was sent in a request. */
function meterIn(req: any): string {
  const meter = sentText(req).match(/<meter>.*?<\/meter>/)?.[0];
  assert.ok(meter, `a meter in the request:\n${sentText(req).slice(-2000)}`);
  return meter;
}

/** The transcripts of every session stored in the world, as one string. */
function allTranscripts(w: World): string {
  const dir = path.join(w.freeholdHome, "sessions");
  return fs.readdirSync(dir).map((id) => {
    const f = path.join(dir, id, "transcript.json");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8") : "";
  }).join("\n");
}

// ---- provider-models ------------------------------------------------------

test("provider-models: -m NAME/model goes to that provider's chat/completions with the model", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  const oa = await fakeOpenAI(() => text("from the provider"));
  const w = new World();
  w.configure({ providers: { local: { base_url: oa.url } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "local/some-model:7b"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "from the provider");
    assert.deepEqual(oa.paths, ["/v1/chat/completions"]);
    assert.equal(oa.requests[0].model, "some-model:7b");
    assert.match(sentText(oa.requests[0]), /hello/);
    assert.equal(api.requests.length, 0, "nothing goes to the Anthropic API");
  } finally {
    await api.close();
    await oa.close();
  }
});

test("provider-models: \"model\" in config picks a provider model", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  const oa = await fakeOpenAI(() => text("from the provider"));
  const w = new World();
  w.configure({ model: "local/configured-model", providers: { local: { base_url: oa.url } } });
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "from the provider");
    assert.equal(oa.requests.length, 1);
    assert.equal(oa.requests[0].model, "configured-model");
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
    await oa.close();
  }
});

test("provider-models: a model id without a slash goes to the Anthropic API", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  const oa = await fakeOpenAI(() => text("from the provider"));
  const w = new World();
  w.configure({ providers: { local: { base_url: oa.url } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "claude-sonnet-5-5"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "from anthropic");
    assert.equal(api.requests.length, 1);
    assert.equal(api.requests[0].model, "claude-sonnet-5-5");
    assert.equal(oa.requests.length, 0);
  } finally {
    await api.close();
    await oa.close();
  }
});

test("provider-models: an unknown provider prefix is an error that lists the known providers", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  const oa = await fakeOpenAI(() => text("from the provider"));
  const w = new World();
  w.configure({ providers: { mybox: { base_url: oa.url } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "nosuch/model"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.notEqual(r.code, 0, "the run fails");
    assert.match(r.stderr, /nosuch/);
    for (const name of ["openai", "ollama", "lmstudio", "mybox"]) assert.match(r.stderr, new RegExp(`\\b${name}\\b`), `lists ${name}`);
    assert.equal(r.stdout.trim(), "");
    assert.equal(api.requests.length, 0);
    assert.equal(oa.requests.length, 0);
  } finally {
    await api.close();
    await oa.close();
  }
});

test("headless-exit-codes: a model with an unknown provider prefix can't start: exit 2, without retrying", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  try {
    const r = await new World().run(["-p", "hello", "-m", "nosuch/model"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /nosuch/);
    assert.doesNotMatch(r.stderr, /retry/);
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
  }
});

test("headless-exit-codes: a \"model\" in config with an unknown provider prefix can't start: exit 2", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  try {
    const w = new World();
    w.configure({ model: "nosuch/model" });
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /nosuch/);
    assert.doesNotMatch(r.stderr, /retry/);
    assert.equal(api.requests.length, 0);
  } finally {
    await api.close();
  }
});

test("provider-models: ollama and lmstudio are built in; overriding base_url keeps their $0 cost", { timeout: 60_000 }, async () => {
  for (const name of ["ollama", "lmstudio"]) {
    const oa = await fakeOpenAI(oneCommand("echo hi"));
    const w = new World();
    w.configure({ providers: { [name]: { base_url: oa.url } } });
    try {
      const r = await w.run(["-p", "hello", "-m", `${name}/qwen3-coder`]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(oa.requests.length, 2);
      assert.equal(oa.requests[0].model, "qwen3-coder");
      assert.match(meterIn(oa.requests[1]), /· cost \$0\.0+ ·/, `${name} costs $0`);
      assert.equal(oa.headers[0].authorization, undefined, `${name} sends no key`);
    } finally {
      await oa.close();
    }
  }
});

test("provider-models: openai is built in; overriding base_url keeps OPENAI_API_KEY and the unknown cost", { timeout: 60_000 }, async () => {
  const oa = await fakeOpenAI(oneCommand("echo hi"));
  const w = new World();
  w.configure({ providers: { openai: { base_url: oa.url } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "openai/gpt-x"], { env: { OPENAI_API_KEY: "sk-uat-openai" } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(oa.requests[0].model, "gpt-x");
    assert.equal(oa.headers[0].authorization, "Bearer sk-uat-openai");
    assert.match(meterIn(oa.requests[1]), /cost unknown/);
  } finally {
    await oa.close();
  }
});

test("provider-models: /model NAME/model in the TUI switches to that provider", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  const oa = await fakeOpenAI(() => text("provider says hi"));
  const w = new World();
  w.configure({ providers: { local: { base_url: oa.url } } });
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("/model local/unlisted-model");
    await t.waitFor("the model notice", () => t.text().includes("model: local/unlisted-model"));
    await t.submit("hello there");
    await t.waitFor("the provider's reply", () => t.text().includes("provider says hi"));
    assert.equal(oa.requests.length, 1);
    assert.equal(oa.requests[0].model, "unlisted-model");
    assert.equal(api.requests.length, 0);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await oa.close();
  }
});

// ---- provider-config --------------------------------------------------------

test("provider-config: api_key_env sends the variable's key as a Bearer token", { timeout: 60_000 }, async () => {
  const oa = await fakeOpenAI(() => text("ok"));
  const w = new World();
  w.configure({ providers: { router: { base_url: oa.url, api_key_env: "UAT_ROUTER_KEY" } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "router/m"], { env: { UAT_ROUTER_KEY: "sk-from-env" } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(oa.headers[0].authorization, "Bearer sk-from-env");
  } finally {
    await oa.close();
  }
});

test("provider-config: with api_key_env unset the turn fails with a message naming the variable", { timeout: 60_000 }, async () => {
  const oa = await fakeOpenAI(() => text("ok"));
  const w = new World();
  w.configure({ providers: { router: { base_url: oa.url, api_key_env: "UAT_UNSET_KEY" } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "router/m"]);
    assert.notEqual(r.code, 0, "the run fails");
    assert.match(r.stderr, /UAT_UNSET_KEY/);
    assert.match(r.stderr, /not set/);
    assert.equal(r.stdout.trim(), "");
  } finally {
    await oa.close();
  }
});

test("provider-config: api_key is sent as a Bearer token, and headers are sent", { timeout: 60_000 }, async () => {
  const oa = await fakeOpenAI(oneCommand("echo hi"));
  const w = new World();
  w.configure({ providers: { box: { base_url: oa.url, api_key: "sk-inline", headers: { "X-Uat-Header": "pelican" } } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "box/m"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(oa.requests.length, 2);
    for (const h of oa.headers) {
      assert.equal(h.authorization, "Bearer sk-inline");
      assert.equal(h["x-uat-header"], "pelican");
    }
  } finally {
    await oa.close();
  }
});

test("provider-config: price makes the meter's cost real; without it the meter says cost unknown", { timeout: 60_000 }, async () => {
  // fakeOpenAI reports 1000 prompt tokens and 20 completion tokens per call.
  const priced = await fakeOpenAI(oneCommand("echo hi"));
  const unpriced = await fakeOpenAI(oneCommand("echo hi"));
  const w = new World();
  w.configure({
    providers: {
      priced: { base_url: priced.url, price: { input: 2, output: 10 } },
      unpriced: { base_url: unpriced.url },
    },
  });
  try {
    const a = await w.run(["-p", "hello", "-m", "priced/m"]);
    assert.equal(a.code, 0, a.stderr);
    // 1000 * $2/M + 20 * $10/M = $0.0022
    assert.match(meterIn(priced.requests[1]), /· cost \$0\.0022\b/);
    const b = await w.run(["-p", "hello", "-m", "unpriced/m"]);
    assert.equal(b.code, 0, b.stderr);
    assert.match(meterIn(unpriced.requests[1]), /· cost unknown ·/);
  } finally {
    await priced.close();
    await unpriced.close();
  }
});

test("provider-config: cached tokens the server reports are counted and show as the meter's cached share", { timeout: 60_000 }, async () => {
  const usage = { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 800 } };
  const oa = await fakeOpenAI(oneCommand("echo hi"), { usage });
  const plain = await fakeOpenAI(oneCommand("echo hi"));
  const w = new World();
  w.configure({
    providers: {
      caching: { base_url: oa.url, price: { input: 2, output: 10, cache_read: 0.5 } },
      plain: { base_url: plain.url, price: { input: 2, output: 10, cache_read: 0.5 } },
    },
  });
  try {
    const r = await w.run(["-p", "hello", "-m", "caching/m"]);
    assert.equal(r.code, 0, r.stderr);
    const meter = meterIn(oa.requests[1]);
    assert.match(meter, /session 1(\.0)?K in \(80% cached\)/);
    // 200 * $2/M + 800 * $0.5/M + 20 * $10/M = $0.0010
    assert.match(meter, /· cost \$0\.0010\b/);
    const p = await w.run(["-p", "hello", "-m", "plain/m"]);
    assert.equal(p.code, 0, p.stderr);
    assert.match(meterIn(plain.requests[1]), /\(0% cached\)/, "nothing cached when the server reports none");
  } finally {
    await oa.close();
    await plain.close();
  }
});

test("provider-config: calls to a provider without price count as $0 toward max_cost_usd", { timeout: 60_000 }, async () => {
  // Three bash calls, then an answer: four model calls in all.
  const steps = (req: any): Block[] => {
    const done = req.messages.filter((m: any) => m.role === "tool").length;
    return done >= 3 ? text("all done") : [{ type: "tool_use", id: `t${done}`, name: "bash", input: { command: "echo hi", description: "run it" } }];
  };
  const unpriced = await fakeOpenAI(steps);
  const priced = await fakeOpenAI(steps);
  const w = new World();
  w.configure({ providers: { unpriced: { base_url: unpriced.url }, priced: { base_url: priced.url, price: { input: 2, output: 10 } } } });
  try {
    const r = await w.run(["-p", "loop", "-m", "unpriced/m", "--max-cost", "0.000001"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "all done");
    assert.equal(unpriced.requests.length, 4);
    assert.doesNotMatch(r.stderr, /max_cost_usd/);
    // The same limit stops a priced provider after its first call.
    const p = await w.run(["-p", "loop", "-m", "priced/m", "--max-cost", "0.000001"]);
    assert.equal(p.code, 1, p.stderr);
    assert.match(p.stderr, /max_cost_usd .* reached/);
    assert.equal(priced.requests.length, 1);
  } finally {
    await unpriced.close();
    await priced.close();
  }
});

test("provider-config: reasoning_effort true sends the effort (high for high and above) and the meter shows it", { timeout: 60_000 }, async () => {
  const cases: [string | null, string][] = [["low", "low"], ["medium", "medium"], ["high", "high"], ["xhigh", "high"], ["max", "high"], [null, "high"]];
  for (const [given, sent] of cases) {
    const oa = await fakeOpenAI(oneCommand("echo hi"));
    const w = new World();
    w.configure({ providers: { reasoner: { base_url: oa.url, reasoning_effort: true } } });
    try {
      const r = await w.run(["-p", "hello", "-m", "reasoner/m", ...(given ? ["-e", given] : [])]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(oa.requests[0].reasoning_effort, sent, `effort ${given ?? "(default)"}`);
      assert.match(meterIn(oa.requests[1]), new RegExp(`· effort ${sent} ·`), `meter for effort ${given ?? "(default)"}`);
    } finally {
      await oa.close();
    }
  }
});

test("provider-config: a reasoning_effort list sends listed levels as is and maps the rest onto the list", { timeout: 60_000 }, async () => {
  const cases: [string | null, string][] = [["low", "low"], ["medium", "low"], ["high", "high"], ["xhigh", "xhigh"], ["max", "xhigh"], [null, "high"]];
  for (const [given, sent] of cases) {
    const oa = await fakeOpenAI(oneCommand("echo hi"));
    const w = new World();
    w.configure({ providers: { qwen: { base_url: oa.url, reasoning_effort: ["xhigh", "low", "high"] } } });
    try {
      const r = await w.run(["-p", "hello", "-m", "qwen/m", ...(given ? ["-e", given] : [])]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(oa.requests[0].reasoning_effort, sent, `effort ${given ?? "(default)"}`);
      assert.match(meterIn(oa.requests[1]), new RegExp(`· effort ${sent} ·`), `meter for effort ${given ?? "(default)"}`);
    } finally {
      await oa.close();
    }
  }
});

test("provider-config: a level below everything on the reasoning_effort list is sent as the lowest listed level", { timeout: 60_000 }, async () => {
  const oa = await fakeOpenAI(oneCommand("echo hi"));
  const w = new World();
  w.configure({ providers: { deep: { base_url: oa.url, reasoning_effort: ["high", "max"] } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "deep/m", "-e", "low"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(oa.requests[0].reasoning_effort, "high");
    assert.match(meterIn(oa.requests[1]), /· effort high ·/);
  } finally {
    await oa.close();
  }
});

test("provider-config: without reasoning_effort none is sent and the meter says effort n/a", { timeout: 60_000 }, async () => {
  const oa = await fakeOpenAI(oneCommand("echo hi"));
  const w = new World();
  w.configure({ providers: { plain: { base_url: oa.url } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "plain/m", "-e", "high"]);
    assert.equal(r.code, 0, r.stderr);
    for (const req of oa.requests) assert.equal("reasoning_effort" in req, false, "no reasoning_effort sent");
    assert.match(meterIn(oa.requests[1]), /· effort n\/a ·/);
  } finally {
    await oa.close();
  }
});

test("provider-config: models show in the /model picker, and picking one uses it", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await fakeApi(() => text("from anthropic"));
  const oa = await fakeOpenAI(() => text("picked model answers"));
  const w = new World();
  w.configure({ providers: { gpubox: { base_url: oa.url, models: ["listed-alpha", "listed-beta"] } } });
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("/model");
    await t.waitFor("the picker", () => t.frame().includes("gpubox/listed-alpha"));
    t.send("listed-beta");
    await t.waitFor("the filtered picker", () => t.frame().includes("filter: listed-beta"));
    await t.waitFor("only the matching model", () => t.frame().includes("gpubox/listed-beta") && !t.frame().includes("gpubox/listed-alpha"));
    t.send("\r");
    await t.waitFor("the model notice", () => t.text().includes("model: gpubox/listed-beta"));
    await t.submit("hello there");
    await t.waitFor("the reply", () => t.text().includes("picked model answers"));
    assert.equal(oa.requests[0].model, "listed-beta");
    assert.equal(api.requests.length, 0);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await oa.close();
  }
});

// ---- provider-switching -----------------------------------------------------

test("provider-switching: a session continued on another provider sends it the earlier conversation, without thinking blocks or max_tokens", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => [
    { type: "thinking", thinking: "secret-anthropic-musings" },
    { type: "text", text: "noted the pelican" },
  ]);
  const oa = await fakeOpenAI(() => text("it was pelican"));
  const w = new World();
  w.configure({ providers: { local: { base_url: oa.url } } });
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    const first = await w.run(["-p", "remember the word pelican"], { env });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(api.requests.length, 1);
    const second = await w.run(["-p", "-c", "-m", "local/m", "which word?"], { env });
    assert.equal(second.code, 0, second.stderr);
    assert.equal(second.stdout.trim(), "it was pelican");
    assert.equal(oa.requests.length, 1);
    const req = oa.requests[0];
    const sent = sentText(req);
    assert.match(sent, /remember the word pelican/);
    assert.match(sent, /noted the pelican/);
    assert.match(sent, /which word\?/);
    assert.doesNotMatch(sent, /secret-anthropic-musings/);
    assert.equal("max_tokens" in req, false, "no max_tokens");
    assert.equal("max_completion_tokens" in req, false, "no max_completion_tokens");
  } finally {
    await api.close();
    await oa.close();
  }
});

test("provider-switching: /model in the TUI switches providers mid-session and the provider gets the earlier conversation", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await fakeApi(() => [
    { type: "thinking", thinking: "secret-anthropic-musings" },
    { type: "text", text: "noted the pelican" },
  ]);
  const oa = await fakeOpenAI(() => text("it was pelican"));
  const w = new World();
  w.configure({ providers: { local: { base_url: oa.url } } });
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("remember the word pelican");
    await t.waitFor("the first reply", () => t.text().includes("noted the pelican"));
    await t.waitFor("the idle prompt", () => t.frame().includes(PROMPT));
    await t.submit("/model local/m");
    await t.waitFor("the model notice", () => t.text().includes("model: local/m"));
    await t.submit("which word?");
    await t.waitFor("the provider's reply", () => t.text().includes("it was pelican"));
    assert.equal(api.requests.length, 1);
    const sent = sentText(oa.requests[0]);
    assert.match(sent, /remember the word pelican/);
    assert.match(sent, /noted the pelican/);
    assert.doesNotMatch(sent, /secret-anthropic-musings/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await oa.close();
  }
});

test("provider-switching: streamed reasoning shows with show_thinking on but isn't kept in the transcript", { skip: noPty, timeout: 90_000 }, async () => {
  let n = 0;
  const oa = await fakeOpenAI(() => (n++ === 0
    ? [{ type: "thinking", thinking: "reasoning-about-herons" }, { type: "text", text: "first answer" }]
    : text("second answer")));
  const w = new World();
  w.configure({ show_thinking: true, providers: { local: { base_url: oa.url } } });
  const t = w.term(["-m", "local/m"]);
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("think about it");
    await t.waitFor("the reply", () => t.text().includes("first answer"));
    await t.waitFor("the reasoning text", () => t.text().includes("reasoning-about-herons"));
    await t.waitFor("the idle prompt", () => t.frame().includes(PROMPT));
    await t.submit("and again");
    await t.waitFor("the second reply", () => t.text().includes("second answer"));
    assert.equal(oa.requests.length, 2);
    assert.match(sentText(oa.requests[1]), /first answer/);
    assert.doesNotMatch(sentText(oa.requests[1]), /reasoning-about-herons/, "reasoning isn't sent back");
    const transcripts = allTranscripts(w);
    assert.match(transcripts, /first answer/);
    assert.doesNotMatch(transcripts, /reasoning-about-herons/, "reasoning isn't kept in the transcript");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await oa.close();
  }
});
