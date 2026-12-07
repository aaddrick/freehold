// The config file and the settings in it, AGENTS.md instructions, thinking
// blocks after the model edits its transcript, and the working-folder option.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, fakeOpenAI, noPty, sleep, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

const text = (t: string): Block[] => [{ type: "text", text: t }];
const bash = (id: string, command: string): Block[] => [{ type: "tool_use", id, name: "bash", input: { command, description: "run the command" } }];
/** Quote for bash. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A model that runs one bash command, then answers with `reply`. */
const oneCommand = (command: string, reply = "final answer") => (req: any): Block[] => {
  const last = req.messages.at(-1);
  const afterTool = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");
  return afterTool ? text(reply) : bash(`t${req.messages.length}`, command);
};

/** A model that answers request n with steps[n] (the last one repeats). */
const scripted = (steps: ((req: any) => Block[])[]) => {
  let n = 0;
  return (req: any) => steps[Math.min(n++, steps.length - 1)](req);
};

/** All the text the model was sent in a request. */
const sentText = (req: any) => JSON.stringify(req.messages);
const blocks = (m: any): any[] => (m && Array.isArray(m.content) ? m.content : []);
/** Every content block of every message in a request. */
const allBlocks = (req: any): any[] => req.messages.flatMap(blocks);
/** How often `s` occurs in `hay`. */
const count = (hay: string, s: string) => hay.split(s).length - 1;

/** The only session's transcript in a fresh world (where the model would find its own file). */
const onlyTranscript = (w: World) => {
  const dir = path.join(w.freeholdHome, "sessions");
  const ids = fs.readdirSync(dir);
  assert.equal(ids.length, 1, `one session: ${ids.join(", ")}`);
  return path.join(dir, ids[0], "transcript.json");
};

/**
 * A shell command that edits a transcript the way a model would: `body` gets
 * the parsed messages as `m` and may change or replace them.
 */
const editCommand = (file: string, body: string) =>
  `${sh(process.execPath)} -e ${sh(`const fs=require("fs");const p=${JSON.stringify(file)};let m=JSON.parse(fs.readFileSync(p,"utf8"));${body};fs.writeFileSync(p,JSON.stringify(m))`)}`;

/** The session id a headless run reports on stderr. */
function sessionId(stderr: string): string {
  const id = stderr.match(/^done .* · session (\S+)$/m)?.[1];
  assert.ok(id, `a session id on stderr:\n${stderr}`);
  return id;
}

/** Terminal output with OSC sequences (which end in BEL) removed: what's left of \x07 is a bell. */
const rangBell = (raw: string) => raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").includes("\x07");

// ---- config-file ------------------------------------------------------------

test("config-file: settings left out keep their defaults", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  try {
    const r = await new World().run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const req = api.requests[0];
    assert.equal(req.model, "claude-opus-5-5");
    assert.equal(req.max_tokens, 64000);
    assert.equal(req.output_config?.effort, "high");
  } finally {
    await api.close();
  }
});

test("config-file: model, reasoning_effort and max_tokens from $FREEHOLD_HOME/config.json are used", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  fs.writeFileSync(path.join(w.freeholdHome, "config.json"), JSON.stringify({ model: "claude-sonnet-5-5", reasoning_effort: "low", max_tokens: 1234 }));
  // With FREEHOLD_HOME set, ~/.freehold is not where settings come from.
  fs.mkdirSync(path.join(w.home, ".freehold"), { recursive: true });
  fs.writeFileSync(path.join(w.home, ".freehold", "config.json"), JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 99 }));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const req = api.requests[0];
    assert.equal(req.model, "claude-sonnet-5-5");
    assert.equal(req.output_config?.effort, "low");
    assert.equal(req.max_tokens, 1234);
  } finally {
    await api.close();
  }
});

test("config-file: without FREEHOLD_HOME, settings come from ~/.freehold/config.json", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  fs.mkdirSync(path.join(w.home, ".freehold"), { recursive: true });
  fs.writeFileSync(path.join(w.home, ".freehold", "config.json"), JSON.stringify({ model: "claude-haiku-5-5", reasoning_effort: "medium", max_tokens: 4321 }));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url, FREEHOLD_HOME: "" } });
    assert.equal(r.code, 0, r.stderr);
    const req = api.requests[0];
    assert.equal(req.model, "claude-haiku-5-5");
    assert.equal(req.output_config?.effort, "medium");
    assert.equal(req.max_tokens, 4321);
  } finally {
    await api.close();
  }
});

// ---- show-thinking ------------------------------------------------------------

const thinker = () => fakeApi(() => [{ type: "thinking", thinking: "pondering-zebra-stripes" }, { type: "text", text: "the considered answer" }]);

test("show-thinking: with show_thinking on, the TUI shows the model's thinking text", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await thinker();
  const w = new World();
  w.configure({ show_thinking: true });
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("think hard");
    await t.waitFor("the reply", () => t.text().includes("the considered answer"));
    await t.waitFor("the thinking text", () => t.text().includes("pondering-zebra-stripes"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("show-thinking: by default the TUI doesn't show the thinking text", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await thinker();
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("think hard");
    await t.waitFor("the reply", () => t.text().includes("the considered answer"));
    await t.waitFor("the idle prompt", () => t.frame().includes(PROMPT));
    await sleep(500);
    assert.doesNotMatch(t.text(), /pondering-zebra-stripes/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- notify-bell --------------------------------------------------------------

/** A model whose reply takes `ms`. */
const slowModel = (ms: number) => fakeApi(async () => {
  await sleep(ms);
  return text("the slow reply");
});

test("notify-bell: by default the bell rings when a turn over 30 s ends", { skip: noPty, timeout: 120_000 }, async () => {
  const api = await slowModel(31_000);
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("take your time");
    await t.waitFor("the model call", () => api.requests.length === 1);
    assert.equal(rangBell(t.raw), false, "no bell before the turn ends");
    await t.waitFor("the reply", () => t.text().includes("the slow reply"), 70_000);
    await t.waitFor("the bell", () => rangBell(t.raw), 10_000);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("notify-bell: a short turn doesn't ring", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await slowModel(0);
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("be quick");
    await t.waitFor("the reply", () => t.text().includes("the slow reply"));
    await t.waitFor("the idle prompt", () => t.frame().includes(PROMPT));
    await sleep(1500);
    assert.equal(rangBell(t.raw), false, "no bell after a short turn");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("notify-bell: with notify off no bell rings after a long turn", { skip: noPty, timeout: 120_000 }, async () => {
  const api = await slowModel(31_000);
  const w = new World();
  w.configure({ notify: "off" });
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("take your time");
    await t.waitFor("the reply", () => t.text().includes("the slow reply"), 70_000);
    await t.waitFor("the idle prompt", () => t.frame().includes(PROMPT));
    await sleep(1500);
    assert.equal(rangBell(t.raw), false, "no bell with notify off");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- refusal-fallback ---------------------------------------------------------

const BETA = "server-side-fallback-2026-07-01";
const betasOf = (h: any): string[] => String(h["anthropic-beta"] ?? "").split(",").map((s) => s.trim()).filter(Boolean);

test("refusal-fallback: Anthropic requests carry fallbacks default and the fallback beta", { timeout: 60_000 }, async () => {
  const api = await fakeApi(oneCommand("echo hi"));
  try {
    const r = await new World().run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 2);
    api.requests.forEach((req, i) => {
      assert.equal(req.fallbacks, "default");
      assert.ok(betasOf(api.headers[i]).includes(BETA), `the beta in ${api.headers[i]["anthropic-beta"]}`);
    });
  } finally {
    await api.close();
  }
});

test("refusal-fallback: fallbacks false in the config turns both off", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  w.configure({ fallbacks: false });
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal("fallbacks" in api.requests[0], false, "no fallbacks field");
    assert.equal(betasOf(api.headers[0]).includes(BETA), false, "no fallback beta");
  } finally {
    await api.close();
  }
});

test("refusal-fallback: other providers never get them", { timeout: 60_000 }, async () => {
  const oa = await fakeOpenAI(() => text("ok"));
  const w = new World();
  w.configure({ fallbacks: true, providers: { local: { base_url: oa.url } } });
  try {
    const r = await w.run(["-p", "hello", "-m", "local/m"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal("fallbacks" in oa.requests[0], false, "no fallbacks field");
    assert.doesNotMatch(JSON.stringify(oa.requests[0]), new RegExp(BETA));
    assert.equal(oa.headers[0]["anthropic-beta"], undefined);
  } finally {
    await oa.close();
  }
});

// ---- agents-md ----------------------------------------------------------------

test("agents-md: AGENTS.md in $FREEHOLD_HOME is sent", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  fs.writeFileSync(path.join(w.freeholdHome, "AGENTS.md"), "global-rule-alpaca");
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(sentText(api.requests[0]), /global-rule-alpaca/);
  } finally {
    await api.close();
  }
});

test("agents-md: without FREEHOLD_HOME, ~/.freehold/AGENTS.md is sent", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  fs.mkdirSync(path.join(w.home, ".freehold"), { recursive: true });
  fs.writeFileSync(path.join(w.home, ".freehold", "AGENTS.md"), "home-rule-llama");
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url, FREEHOLD_HOME: "" } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(sentText(api.requests[0]), /home-rule-llama/);
  } finally {
    await api.close();
  }
});

test("agents-md: files from the repo root down to the current folder are sent, CLAUDE.md where a folder has no AGENTS.md", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  const repo = path.join(w.cwd, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q"], { cwd: repo });
  w.write("AGENTS.md", "above-the-repo-rule"); // outside the repo
  w.write("repo/AGENTS.md", "repo-root-rule");
  w.write("repo/pkg/CLAUDE.md", "pkg-claude-rule");
  w.write("repo/pkg/app/AGENTS.md", "app-agents-rule");
  w.write("repo/pkg/app/CLAUDE.md", "app-claude-rule");
  w.write("repo/other/AGENTS.md", "sibling-rule");
  try {
    const r = await w.run(["-p", "hello", "-C", path.join(repo, "pkg", "app")], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const sent = sentText(api.requests[0]);
    for (const rule of ["repo-root-rule", "pkg-claude-rule", "app-agents-rule"]) assert.match(sent, new RegExp(rule), `${rule} is sent`);
    for (const rule of ["above-the-repo-rule", "app-claude-rule", "sibling-rule"]) assert.doesNotMatch(sent, new RegExp(rule), `${rule} isn't sent`);
  } finally {
    await api.close();
  }
});

test("agents-md: they're sent with the first message, not again later", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  fs.writeFileSync(path.join(w.freeholdHome, "AGENTS.md"), "global-rule-alpaca");
  w.write("AGENTS.md", "project-rule-vicuna");
  execFileSync("git", ["init", "-q"], { cwd: w.cwd });
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    const first = await w.run(["-p", "first message"], { env });
    assert.equal(first.code, 0, first.stderr);
    const second = await w.run(["-p", "-c", "second message"], { env });
    assert.equal(second.code, 0, second.stderr);
    const last = api.requests.at(-1);
    assert.match(sentText(last), /second message/);
    for (const rule of ["global-rule-alpaca", "project-rule-vicuna"]) {
      assert.equal(count(sentText(last), rule), 1, `${rule} appears once`);
      assert.match(JSON.stringify(last.messages[0]), new RegExp(rule), `${rule} is in the first message`);
    }
  } finally {
    await api.close();
  }
});

// ---- thinking-after-edit --------------------------------------------------------

test("thinking-after-edit: after the model edits its transcript, the next request has no thinking blocks; text and tool calls stay", { timeout: 60_000 }, async () => {
  const w = new World();
  const api = await fakeApi(
    scripted([
      () => [
        { type: "thinking", thinking: "musing-before-edit" },
        { type: "text", text: "editing my notes now" },
        ...bash("t1", editCommand(onlyTranscript(w), `m=JSON.parse(JSON.stringify(m).split("pel"+"ican").join("heron"))`)),
      ],
      () => [{ type: "thinking", thinking: "musing-after-edit" }, ...bash("t2", "echo second")],
      () => text("done"),
    ]),
  );
  try {
    const r = await w.run(["-p", "remember the word pelican"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 3);
    const afterEdit = api.requests[1];
    assert.match(sentText(afterEdit), /remember the word heron/, "the edit took effect");
    assert.deepEqual(allBlocks(afterEdit).filter((b) => b.type === "thinking" || b.type === "redacted_thinking"), [], "no thinking blocks");
    assert.ok(allBlocks(afterEdit).some((b) => b.type === "text" && b.text === "editing my notes now"), "the text is kept");
    assert.ok(allBlocks(afterEdit).some((b) => b.type === "tool_use" && b.id === "t1"), "the tool call is kept");
    // Dropped once: the next step's thinking is sent again.
    const later = allBlocks(api.requests[2]).filter((b) => b.type === "thinking");
    assert.deepEqual(later.map((b) => b.thinking), ["musing-after-edit"]);
  } finally {
    await api.close();
  }
});

test("thinking-after-edit: when nothing is edited, thinking blocks stay in history", { timeout: 60_000 }, async () => {
  const api = await fakeApi(
    scripted([
      () => [{ type: "thinking", thinking: "musing-one" }, ...bash("t1", "echo one")],
      () => [{ type: "thinking", thinking: "musing-two" }, ...bash("t2", "echo two")],
      () => text("done"),
    ]),
  );
  try {
    const r = await new World().run(["-p", "do two things"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 3);
    assert.deepEqual(allBlocks(api.requests[1]).filter((b) => b.type === "thinking").map((b) => b.thinking), ["musing-one"]);
    assert.deepEqual(allBlocks(api.requests[2]).filter((b) => b.type === "thinking").map((b) => b.thinking), ["musing-one", "musing-two"]);
  } finally {
    await api.close();
  }
});

// ---- cwd-option -----------------------------------------------------------------

test("cwd-option: -C DIR and --cwd DIR run the model's commands in that folder", { timeout: 60_000 }, async () => {
  for (const flag of ["-C", "--cwd"]) {
    const api = await fakeApi(oneCommand("pwd"));
    const w = new World();
    const other = fs.realpathSync(fs.mkdtempSync(path.join(w.freeholdHome, "other-")));
    try {
      const r = await w.run(["-p", "where am I", flag, other], { env: { ANTHROPIC_BASE_URL: api.url } });
      assert.equal(r.code, 0, r.stderr);
      const result = allBlocks(api.requests[1]).find((b) => b.type === "tool_result");
      assert.ok(result, "a tool result");
      const out = JSON.stringify(result.content);
      assert.ok(out.includes(other), `${flag}: pwd printed ${other}: ${out}`);
      assert.ok(!out.includes(w.cwd), `${flag}: not the folder freehold was started in`);
    } finally {
      await api.close();
    }
  }
});

test("cwd-option: the session belongs to that folder for freehold sessions and -c", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("noted"));
  const w = new World();
  const other = fs.realpathSync(fs.mkdtempSync(path.join(w.freeholdHome, "other-")));
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    const first = await w.run(["-p", "remember the word pelican", "-C", other], { env });
    assert.equal(first.code, 0, first.stderr);
    const id = sessionId(first.stderr);

    const there = await w.run(["sessions", "-C", other]);
    assert.equal(there.code, 0, there.stderr);
    assert.match(there.stdout, new RegExp(id));
    const here = await w.run(["sessions"]);
    assert.equal(here.code, 0, here.stderr);
    assert.doesNotMatch(here.stdout, new RegExp(id), "not listed for the folder freehold was started in");

    const cont = await w.run(["-p", "-c", "--cwd", other, "which word?"], { env });
    assert.equal(cont.code, 0, cont.stderr);
    assert.equal(sessionId(cont.stderr), id);
    assert.match(sentText(api.requests.at(-1)), /remember the word pelican/);

    const fresh = await w.run(["-p", "-c", "which word?"], { env });
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.match(fresh.stderr, /no earlier session in this folder/);
    assert.notEqual(sessionId(fresh.stderr), id);
  } finally {
    await api.close();
  }
});
