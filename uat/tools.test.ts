// The bash tool: its schema, titles, timeouts, output cap, detached jobs and
// Esc. The fake model is scripted call by call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, fakeApi, noPty, pidsWith, waitGone, waitPids, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** A command that sleeps for a unique number of seconds: the number tags its processes. */
const sleeper = () => `sleep ${400_000 + Math.floor(Math.random() * 500_000)}`;

const bash = (req: any, input: Record<string, unknown>): Block => ({ type: "tool_use", id: `t${req.messages.length}`, name: "bash", input: { description: "a command", ...input } });
const say = (text: string): Block[] => [{ type: "text", text }];

/** A model scripted call by call: `steps[i]` answers the i-th request; past the end it says "done". */
function scripted(steps: ((req: any) => Block[] | Promise<Block[]>)[]) {
  let n = 0;
  return (req: any) => (steps[n++] ?? (() => say("done")))(req);
}

/** The tool result the model was sent last, as text. */
function lastResult(req: any): string {
  const b = req.messages.at(-1).content.find((x: any) => x.type === "tool_result");
  assert.ok(b, "the last message carries a tool result");
  return typeof b.content === "string" ? b.content : b.content.map((c: any) => c.text ?? "").join("\n");
}

/** Kill whatever is left with `tag` (for processes the test expects to outlive the turn). */
async function killAll(tag: string): Promise<void> {
  for (const pid of await pidsWith(tag)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

test("bash-tool: the model is offered one tool, bash, with command, description and an optional timeout_s", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => say("hi"));
  try {
    const r = await new World().run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const tools = api.requests[0].tools;
    assert.deepEqual(tools.map((t: any) => t.name), ["bash"]);
    const schema = tools[0].input_schema;
    for (const p of ["command", "description", "timeout_s"]) assert.ok(schema.properties[p], `a ${p} parameter`);
    assert.ok(schema.required.includes("command") && schema.required.includes("description"));
    assert.ok(!schema.required.includes("timeout_s"), "timeout_s is optional");
  } finally {
    await api.close();
  }
});

test("bash-tool: the command's description is shown as its title", { timeout: 60_000 }, async () => {
  const api = await fakeApi(scripted([(r) => [bash(r, { command: "true", description: "count the pelicans" })]]));
  try {
    const r = await new World().run(["-p", "count"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /● count the pelicans/);
  } finally {
    await api.close();
  }
});

test("bash-tool: a command past its timeout_s is killed with everything it started, and the model is told", { timeout: 60_000 }, async () => {
  const tag = sleeper();
  let result = "";
  let left: number[] = [];
  let called = 0;
  let answered = 0;
  const api = await fakeApi(
    scripted([
      (r) => {
        called = Date.now();
        // The backgrounded sleep is a child the command started; both must go.
        return [bash(r, { command: `${tag} & ${tag}; echo never`, timeout_s: 2 })];
      },
      async (r) => {
        answered = Date.now();
        result = lastResult(r);
        left = await pidsWith(tag);
        return say("ok");
      },
    ]),
  );
  try {
    const r = await new World().run(["-p", "wait"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(answered - called < 15_000, `killed after the timeout (${answered - called} ms)`);
    assert.match(result, /timed? ?out|timeout/i);
    assert.doesNotMatch(result, /never/);
    assert.deepEqual(left, [], "no process of the command is left when the model hears back");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("bash-tool: bash_timeout_s in the config sets the default timeout", { timeout: 60_000 }, async () => {
  const tag = sleeper();
  let result = "";
  let called = 0;
  let answered = 0;
  const api = await fakeApi(
    scripted([
      (r) => {
        called = Date.now();
        return [bash(r, { command: tag })];
      },
      (r) => {
        answered = Date.now();
        result = lastResult(r);
        return say("ok");
      },
    ]),
  );
  const w = new World();
  w.configure({ bash_timeout_s: 2 });
  try {
    const r = await w.run(["-p", "wait"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(answered - called < 15_000, `killed after the configured timeout (${answered - called} ms)`);
    assert.match(result, /timed? ?out|timeout/i);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("bash-tool: tool_output_max_chars caps the output the model gets", { timeout: 60_000 }, async () => {
  const results: string[] = [];
  const api = await fakeApi(
    scripted([
      (r) => [bash(r, { command: "printf 'Q%.0s' $(seq 1 20000)" })],
      (r) => {
        results.push(lastResult(r));
        return say("ok");
      },
    ]),
  );
  const w = new World();
  w.configure({ tool_output_max_chars: 1000 });
  try {
    const r = await w.run(["-p", "print a lot"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const xs = (results[0]!.match(/Q/g) ?? []).length;
    assert.ok(xs > 0 && xs <= 1000, `the model got ${xs} of the 20000 characters`);
    assert.ok(results[0]!.length < 1500, `the result is ${results[0]!.length} characters`);
  } finally {
    await api.close();
  }
});

test("bash-tool: a job detached with & or nohup doesn't hold the turn open and keeps running", { timeout: 60_000 }, async () => {
  const tagAmp = sleeper();
  const tagNohup = sleeper();
  let called = 0;
  let answered = 0;
  let running: number[][] = [];
  const api = await fakeApi(
    scripted([
      (r) => {
        called = Date.now();
        // The `&` job keeps the command's stdout; the nohup one writes to its own file.
        return [bash(r, { command: `${tagAmp} & nohup ${tagNohup} >/dev/null 2>&1 & echo started` })];
      },
      async () => {
        answered = Date.now();
        running = [await pidsWith(tagAmp), await pidsWith(tagNohup)];
        return say("ok");
      },
    ]),
  );
  try {
    const r = await new World().run(["-p", "detach"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(answered - called < 10_000, `the command returned at once (${answered - called} ms)`);
    assert.ok(running[0]!.length > 0, "the & job is still running");
    assert.ok(running[1]!.length > 0, "the nohup job is still running");
  } finally {
    await api.close();
    await killAll(tagAmp);
    await killAll(tagNohup);
  }
});

test("bash-tool: Esc in the TUI kills the running command's whole process tree", { skip: noPty, timeout: 90_000 }, async () => {
  const tag = sleeper();
  const api = await fakeApi(scripted([(r) => [bash(r, { command: `${tag} & ${tag}; echo never`, description: "a long wait" })]]));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("wait for a while");
    await t.waitFor("the command's title", () => t.frame().includes("a long wait"));
    await waitPids(tag, (n) => n >= 2, "the command and its child running");
    t.send("\x1b");
    await waitGone(tag);
    await t.waitFor("the prompt again", () => t.frame().includes(PROMPT));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await killAll(tag);
  }
});
