// Hooks: shell commands freehold runs at points in the loop (docs/hooks.md).
// Each hook here is a small shell command that saves its stdin to a file in the
// project folder, so the tests can read the events it got.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, noPty, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** A model that runs one bash command, then answers with `reply`. */
const oneCommand = (command: string, reply = "final answer") => (req: any): Block[] => {
  const last = req.messages.at(-1);
  const afterTool = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");
  return afterTool ? [{ type: "text", text: reply }] : [{ type: "tool_use", id: "toolu_hook1", name: "bash", input: { command, description: "run the command" } }];
};

/** A model that only ever answers with text. */
const justText = (text = "done") => (): Block[] => [{ type: "text", text }];

/** A shell snippet that saves the hook's stdin as `name` in the project folder. */
const save = (name: string) => `cat > "$FREEHOLD_PROJECT_DIR/${name}"`;

/** The JSON event a hook saved with `save(name)`. */
const event = (w: World, name: string) => JSON.parse(fs.readFileSync(path.join(w.cwd, name), "utf8"));

/** The text of the tool_result block in a request (all its parts joined). */
const toolResult = (req: any): string => {
  const block = req.messages.at(-1).content.find((b: any) => b.type === "tool_result");
  assert.ok(block, "the request carries a tool_result");
  return typeof block.content === "string" ? block.content : block.content.map((c: any) => c.text ?? "").join("\n");
};

/** All the text the model was sent in a request. */
const sentText = (req: any) => JSON.stringify(req.messages);

const sessionId = (stdout: string) => JSON.parse(stdout.split("\n")[0]).id as string;

// ---- SessionStart --------------------------------------------------------

test("hook-session-start: stdout is added to the first message and the event carries the session fields", { timeout: 60_000 }, async () => {
  const api = await fakeApi(justText());
  const w = new World();
  w.configure({ hooks: { SessionStart: [{ command: `${save("start.json")}; echo "remember the pelicans"` }] } });
  try {
    const r = await w.run(["-p", "hello", "--json"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 1);
    assert.match(sentText(api.requests[0]), /remember the pelicans/);
    const e = event(w, "start.json");
    assert.equal(e.hook_event_name, "SessionStart");
    assert.equal(e.session_id, sessionId(r.stdout));
    assert.equal(e.cwd, w.cwd);
    assert.equal(typeof e.transcript_path, "string");
    assert.ok(e.transcript_path.length > 0, "a transcript path");
    assert.equal(typeof e.source, "string");
    assert.ok(e.source.length > 0, "a source");
  } finally {
    await api.close();
  }
});

// ---- UserPromptSubmit ----------------------------------------------------

test("hook-user-prompt-submit: stdout on exit 0 is added to the prompt; the event carries the prompt", { timeout: 60_000 }, async () => {
  const api = await fakeApi(justText());
  const w = new World();
  w.configure({ hooks: { UserPromptSubmit: [{ command: `${save("submit.json")}; echo "extra context about otters"` }] } });
  try {
    const r = await w.run(["-p", "tell me about birds"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const sent = sentText(api.requests[0]);
    assert.match(sent, /tell me about birds/);
    assert.match(sent, /extra context about otters/);
    const e = event(w, "submit.json");
    assert.equal(e.hook_event_name, "UserPromptSubmit");
    assert.equal(e.prompt, "tell me about birds");
  } finally {
    await api.close();
  }
});

test("hook-user-prompt-submit: exit 2 means the prompt is not sent and the reason is shown", { timeout: 60_000 }, async () => {
  const api = await fakeApi(justText());
  const w = new World();
  w.configure({ hooks: { UserPromptSubmit: [{ command: `echo "no prompts about secrets" >&2; exit 2` }] } });
  try {
    const r = await w.run(["-p", "the secret plan"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(api.requests.length, 0, "the model got no request");
    assert.match(r.stderr, /no prompts about secrets/);
    assert.doesNotMatch(r.stdout, /done/);
  } finally {
    await api.close();
  }
});

test('hook-user-prompt-submit: stdout {"decision":"block"} blocks the prompt like exit 2', { timeout: 60_000 }, async () => {
  const api = await fakeApi(justText());
  const w = new World();
  w.configure({ hooks: { UserPromptSubmit: [{ command: `echo '{"decision":"block","reason":"blocked by policy 42"}'` }] } });
  try {
    const r = await w.run(["-p", "anything"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(api.requests.length, 0, "the model got no request");
    assert.match(r.stderr, /blocked by policy 42/);
  } finally {
    await api.close();
  }
});

test("hook-user-prompt-submit: in the TUI a blocked prompt isn't sent and the reason is on screen", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await fakeApi(justText("should not appear"));
  const w = new World();
  w.configure({ hooks: { UserPromptSubmit: [{ command: `echo "try again tomorrow" >&2; exit 2` }] } });
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("hello there");
    await t.waitFor("the block reason", () => t.text().includes("try again tomorrow"));
    assert.equal(api.requests.length, 0, "the model got no request");
    assert.ok(!t.text().includes("should not appear"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- PreToolUse ----------------------------------------------------------

test("hook-pre-tool-use: exit 2 stops the call and the reason is its result", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("touch ran.txt"));
  const w = new World();
  w.configure({ hooks: { PreToolUse: [{ command: `${save("pre.json")}; echo "touching is not allowed" >&2; exit 2` }] } });
  try {
    const r = await w.run(["-p", "touch it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(w.cwd, "ran.txt")), "the command didn't run");
    assert.equal(api.requests.length, 2);
    assert.match(toolResult(api.requests[1]), /touching is not allowed/);
    const e = event(w, "pre.json");
    assert.equal(e.hook_event_name, "PreToolUse");
    assert.equal(e.tool_name, "bash");
    assert.equal(e.tool_input.command, "touch ran.txt");
    assert.equal(e.tool_use_id, "toolu_hook1");
  } finally {
    await api.close();
  }
});

test('hook-pre-tool-use: stdout {"decision":"block"} stops the call like exit 2', { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("touch ran.txt"));
  const w = new World();
  w.configure({ hooks: { PreToolUse: [{ command: `echo '{"decision":"block","reason":"guard says no"}'` }] } });
  try {
    const r = await w.run(["-p", "touch it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(w.cwd, "ran.txt")), "the command didn't run");
    assert.match(toolResult(api.requests[1]), /guard says no/);
  } finally {
    await api.close();
  }
});

// ---- PostToolUse ---------------------------------------------------------

test("hook-post-tool-use: exit 2 appends the reason to the result; the event carries the tool response", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo output-from-tool"));
  const w = new World();
  w.configure({ hooks: { PostToolUse: [{ command: `${save("post.json")}; echo "please lint that" >&2; exit 2` }] } });
  try {
    const r = await w.run(["-p", "run it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const result = toolResult(api.requests[1]);
    assert.match(result, /output-from-tool/);
    assert.match(result, /please lint that/);
    assert.ok(result.indexOf("please lint that") > result.indexOf("output-from-tool"), "the reason comes after the output");
    const e = event(w, "post.json");
    assert.equal(e.hook_event_name, "PostToolUse");
    assert.equal(e.tool_name, "bash");
    assert.equal(e.tool_input.command, "echo output-from-tool");
    assert.equal(e.tool_use_id, "toolu_hook1");
    assert.ok(e.tool_response !== undefined, "a tool_response");
    assert.match(JSON.stringify(e.tool_response), /output-from-tool/);
  } finally {
    await api.close();
  }
});

test("hook-post-tool-use: JSON additionalContext on exit 0 is appended to the result", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo output-from-tool"));
  const w = new World();
  w.configure({ hooks: { PostToolUse: [{ command: `echo '{"additionalContext":"note from the linter"}'` }] } });
  try {
    const r = await w.run(["-p", "run it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const result = toolResult(api.requests[1]);
    assert.match(result, /output-from-tool/);
    assert.match(result, /note from the linter/);
    assert.ok(result.indexOf("note from the linter") > result.indexOf("output-from-tool"), "the context comes after the output");
  } finally {
    await api.close();
  }
});

// ---- Stop ----------------------------------------------------------------

test("hook-stop: exit 2 makes the model continue with the reason, at most 8 times per turn", { timeout: 60_000 }, async () => {
  const api = await fakeApi(justText("all done"));
  const w = new World();
  w.configure({ hooks: { Stop: [{ command: `{ cat; echo; } >> "$FREEHOLD_PROJECT_DIR/stop.jsonl"; echo "tests still fail" >&2; exit 2` }] } });
  try {
    const r = await w.run(["-p", "fix the tests"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(api.requests.length, 9, `one call plus 8 continuations\n${r.stderr}`);
    for (const req of api.requests.slice(1)) assert.match(JSON.stringify(req.messages.at(-1)), /tests still fail/);
    const events = fs.readFileSync(path.join(w.cwd, "stop.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(events.length >= 8, `the hook ran ${events.length} times`);
    for (const e of events) {
      assert.equal(e.hook_event_name, "Stop");
      assert.equal(typeof e.stop_hook_active, "boolean");
    }
    assert.equal(r.stdout.trim(), "all done");
  } finally {
    await api.close();
  }
});

test("hook-stop: once the hook lets it stop, the turn ends", { timeout: 60_000 }, async () => {
  const api = await fakeApi(justText("finished"));
  const w = new World();
  // Blocks the first time only.
  w.configure({ hooks: { Stop: [{ command: `f="$FREEHOLD_PROJECT_DIR/stopped-once"; if [ -e "$f" ]; then exit 0; fi; touch "$f"; echo "run the tests first" >&2; exit 2` }] } });
  try {
    const r = await w.run(["-p", "do it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 2);
    assert.match(JSON.stringify(api.requests[1].messages.at(-1)), /run the tests first/);
    assert.equal(r.stdout.trim(), "finished");
  } finally {
    await api.close();
  }
});

// ---- Config --------------------------------------------------------------

test("hook-config: matcher must match the whole tool name; omitted or * matches every tool", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo hi"));
  const w = new World();
  w.configure({
    hooks: {
      PreToolUse: [
        { matcher: "bas", command: "touch partial" },
        { matcher: "ash", command: "touch partial-end" },
        { matcher: "ba.h", command: "touch regex" },
        { matcher: "bash", command: "touch exact" },
        { matcher: "*", command: "touch star" },
        { command: "touch omitted" },
        { matcher: "mcp__.*", command: "touch other-tool" },
      ],
    },
  });
  try {
    const r = await w.run(["-p", "go"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const ran = (f: string) => fs.existsSync(path.join(w.cwd, f));
    for (const f of ["regex", "exact", "star", "omitted"]) assert.ok(ran(f), `the ${f} hook fired`);
    for (const f of ["partial", "partial-end", "other-tool"]) assert.ok(!ran(f), `the ${f} hook didn't fire`);
  } finally {
    await api.close();
  }
});

test("hook-config: the Claude Code shape { matcher, hooks: [{ type, command }] } works", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("touch ran.txt"));
  const w = new World();
  w.configure({
    hooks: {
      PreToolUse: [{ matcher: "bash", hooks: [{ type: "command", command: `${save("cc.json")}; echo "blocked the Claude Code way" >&2; exit 2` }] }],
    },
  });
  try {
    const r = await w.run(["-p", "go"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(event(w, "cc.json").tool_name, "bash");
    assert.ok(!fs.existsSync(path.join(w.cwd, "ran.txt")), "the hook blocked the call");
    assert.match(toolResult(api.requests[1]), /blocked the Claude Code way/);
  } finally {
    await api.close();
  }
});

test("hook-config: hooks run in the session's folder with FREEHOLD, FREEHOLD_SESSION_ID and FREEHOLD_PROJECT_DIR", { timeout: 60_000 }, async () => {
  const api = await fakeApi(justText());
  const w = new World();
  w.configure({
    hooks: { UserPromptSubmit: [{ command: `printf '%s\\n' "$(pwd -P)" "$FREEHOLD" "$FREEHOLD_SESSION_ID" "$FREEHOLD_PROJECT_DIR" > hook-env.txt` }] },
  });
  try {
    const r = await w.run(["-p", "hi", "--json"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const file = path.join(w.cwd, "hook-env.txt");
    assert.ok(fs.existsSync(file), "the hook wrote into the session's folder");
    const [cwd, freehold, sid, dir] = fs.readFileSync(file, "utf8").split("\n");
    assert.equal(cwd, w.cwd);
    assert.equal(freehold, "1");
    assert.equal(sid, sessionId(r.stdout));
    assert.equal(fs.realpathSync(dir), w.cwd);
  } finally {
    await api.close();
  }
});

test("hook-config: another non-zero exit is shown as a warning and doesn't block", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("touch ran.txt", "the end"));
  const w = new World();
  w.configure({ hooks: { PreToolUse: [{ command: `echo "guard crashed badly" >&2; exit 1` }] } });
  try {
    const r = await w.run(["-p", "go"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(w.cwd, "ran.txt")), "the command ran anyway");
    assert.match(r.stderr, /guard crashed badly|exit 1/);
    assert.doesNotMatch(toolResult(api.requests[1]), /guard crashed badly/);
    assert.equal(r.stdout.trim(), "the end");
  } finally {
    await api.close();
  }
});

test("hook-config: a hook running past timeout_s doesn't hold up the run", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("touch ran.txt"));
  const w = new World();
  w.configure({ hooks: { PreToolUse: [{ command: "sleep 40", timeout_s: 1 }] } });
  try {
    const started = Date.now();
    const r = await w.run(["-p", "go"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 35_000 });
    const took = Date.now() - started;
    assert.equal(r.code, 0, r.stderr);
    assert.ok(took < 30_000, `the run took ${took} ms`);
    assert.equal(api.requests.length, 2, "the run went on past the hook");
  } finally {
    await api.close();
  }
});

test("hook-config: --no-hooks turns hooks off for a run", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("touch ran.txt"));
  const w = new World();
  w.configure({
    hooks: {
      SessionStart: [{ command: "touch session-hook" }],
      UserPromptSubmit: [{ command: "touch prompt-hook" }],
      PreToolUse: [{ command: "touch pre-hook; exit 2" }],
      PostToolUse: [{ command: "touch post-hook" }],
      Stop: [{ command: "touch stop-hook" }],
    },
  });
  try {
    const r = await w.run(["-p", "go", "--no-hooks"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(w.cwd, "ran.txt")), "the command ran");
    for (const f of ["session-hook", "prompt-hook", "pre-hook", "post-hook", "stop-hook"]) {
      assert.ok(!fs.existsSync(path.join(w.cwd, f)), `${f} didn't run`);
    }
  } finally {
    await api.close();
  }
});

test("hook-config: /hooks in the TUI lists the configured hooks", { skip: noPty, timeout: 90_000 }, async () => {
  const w = new World();
  w.configure({
    hooks: {
      PreToolUse: [{ matcher: "bash", command: "echo guard-hook-cmd" }],
      Stop: [{ hooks: [{ type: "command", command: "echo stop-hook-cmd" }] }],
    },
  });
  const t = w.term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("/hooks");
    await t.waitFor("the hook list", () => {
      const s = t.text();
      return s.includes("guard-hook-cmd") && s.includes("stop-hook-cmd");
    });
    const s = t.text();
    assert.match(s, /PreToolUse.*guard-hook-cmd/);
    assert.match(s, /Stop.*stop-hook-cmd/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});
