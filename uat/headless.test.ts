// Headless runs (`freehold -p`), driven as a script or CI job would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, fakeApi, sleep, type Block } from "./harness/index.js";

/** A model that runs one bash command, then answers with `reply`. */
const oneCommand = (command: string, reply = "final answer") => (req: any): Block[] => {
  const last = req.messages.at(-1);
  const afterTool = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");
  return afterTool ? [{ type: "text", text: reply }] : [{ type: "tool_use", id: `t${req.messages.length}`, name: "bash", input: { command, description: "run the command" } }];
};

/** All the text the model was sent in a request. */
const sentText = (req: any) => JSON.stringify(req.messages);

test("headless-output: the reply goes to stdout, the activity to stderr", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo out-of-band", "the final reply"));
  try {
    const r = await new World().run(["-p", "do the thing"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "the final reply");
    assert.match(r.stderr, /● run the command/);
    assert.match(r.stderr, /done \(done\) in .* · session \S+/);
    assert.doesNotMatch(r.stdout, /out-of-band/);
  } finally {
    await api.close();
  }
});

test("headless-output: --json prints one JSON event per line, starting with the session", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo hi"));
  try {
    const r = await new World().run(["-p", "do the thing", "--json"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const events = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(events[0].type, "session");
    assert.ok(events[0].id);
    const types = events.map((e) => e.type);
    for (const t of ["tool_start", "tool_end", "meter"]) assert.ok(types.includes(t), `a ${t} event in ${types.join(", ")}`);
    assert.ok(events.some((e) => JSON.stringify(e).includes("final answer")), "the reply is among the events");
  } finally {
    await api.close();
  }
});

test("headless-output: `-p -` reads the task from stdin", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "read it" }]);
  try {
    const r = await new World().run(["-p", "-"], { input: "a task about pelicans\n", env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "read it");
    assert.match(sentText(api.requests[0]), /a task about pelicans/);
  } finally {
    await api.close();
  }
});

test("headless-exit-codes: 0 when the task finishes", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "done" }]);
  try {
    const r = await new World().run(["-p", "finish"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
  } finally {
    await api.close();
  }
});

test("headless-exit-codes: 1 when a limit stops the run", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo again"));
  try {
    const r = await new World().run(["-p", "loop", "--max-turns", "1"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /max_turns/);
  } finally {
    await api.close();
  }
});

test("headless-exit-codes: 2 when the run can't start", { timeout: 60_000 }, async () => {
  const w = new World();
  const unknownOption = await w.run(["-p", "x", "--no-such-option"]);
  assert.equal(unknownOption.code, 2, unknownOption.stderr);
  assert.match(unknownOption.stderr, /no-such-option/);
  const unknownAgent = await w.run(["-p", "-a", "no-such-agent", "x"]);
  assert.equal(unknownAgent.code, 2, unknownAgent.stderr);
  assert.match(unknownAgent.stderr, /no-such-agent/);
});

test("headless-exit-codes: 130 when interrupted with Ctrl-C", { timeout: 60_000 }, async () => {
  let seen!: () => void;
  const called = new Promise<void>((r) => (seen = r));
  const api = await fakeApi(() => {
    seen();
    return new Promise<Block[]>(() => {}); // never answers
  });
  const w = new World();
  const p = w.start(["-p", "wait forever"], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    const exited = new Promise<number | null>((r) => p.on("exit", (code) => r(code)));
    await called;
    await sleep(200);
    p.kill("SIGINT");
    const code = await Promise.race([exited, sleep(15_000).then(() => "still running")]);
    assert.equal(code, 130);
  } finally {
    p.kill("SIGKILL");
    await api.close();
  }
});

test("meter-shows-model: the meter after each step names the model and the effort", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo hi"));
  try {
    const r = await new World().run(["-p", "x", "-m", "claude-sonnet-4-5", "-e", "high"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const meter = sentText(api.requests[1]).match(/<meter>.*?<\/meter>/)?.[0];
    assert.ok(meter, "the second request carries a meter");
    assert.match(meter, /model claude-sonnet-4-5\b/);
    assert.match(meter, /effort high\b/);
    for (const part of ["context", "tokens", "cost|\\$", "elapsed"]) assert.match(meter, new RegExp(part));
  } finally {
    await api.close();
  }
});

test("continue-session: -c continues the latest session in this folder", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "noted" }]);
  const w = new World();
  try {
    const first = await w.run(["-p", "remember the word pelican"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(first.code, 0, first.stderr);
    const second = await w.run(["-p", "-c", "which word?"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(second.code, 0, second.stderr);
    const sent = sentText(api.requests.at(-1));
    assert.match(sent, /remember the word pelican/);
    assert.match(sent, /noted/);
    assert.match(sent, /which word\?/);
  } finally {
    await api.close();
  }
});

test("continue-session: with no earlier session, -c says so and starts a new one", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "fresh" }]);
  try {
    const r = await new World().run(["-p", "-c", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /no earlier session in this folder; starting a new one/);
    assert.equal(r.stdout.trim(), "fresh");
  } finally {
    await api.close();
  }
});
