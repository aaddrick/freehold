// Sessions: resuming by id, listing them, and the transcript file that holds a
// session's context. Headless where possible, as a script would drive it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, cli, fakeApi, noPty, type Block } from "./harness/index.js";

/** All the text the model was sent in a request. */
const sentText = (req: any) => JSON.stringify(req.messages);
const text = (t: string): Block[] => [{ type: "text", text: t }];
const bash = (id: string, command: string): Block[] => [{ type: "tool_use", id, name: "bash", input: { command, description: "run the command" } }];
/** Quote for bash. */
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The session id a headless run reports on stderr. */
function sessionId(stderr: string): string {
  const id = stderr.match(/^done .* · session (\S+)$/m)?.[1];
  assert.ok(id, `a session id on stderr:\n${stderr}`);
  return id;
}

/** Ids of the sessions stored under the world's FREEHOLD_HOME. */
const storedSessions = (w: World) => fs.readdirSync(path.join(w.freeholdHome, "sessions"));
const transcriptOf = (w: World, id: string) => path.join(w.freeholdHome, "sessions", id, "transcript.json");

/**
 * A shell command that edits a transcript the way a model would: `body` gets
 * the parsed messages as `m` and may change or replace them.
 */
const editCommand = (file: string, body: string) =>
  `${sh(process.execPath)} -e ${sh(`const fs=require("fs");const p=${JSON.stringify(file)};let m=JSON.parse(fs.readFileSync(p,"utf8"));${body};fs.writeFileSync(p,JSON.stringify(m))`)}`;

/** The only session in a fresh world (where the model would find its own file). */
const onlyTranscript = (w: World) => {
  const ids = storedSessions(w);
  assert.equal(ids.length, 1, `one session: ${ids.join(", ")}`);
  return transcriptOf(w, ids[0]);
};

/** A model that answers request n with steps[n] (the last one repeats). */
const scripted = (steps: ((req: any) => Block[])[]) => {
  let n = 0;
  return (req: any) => steps[Math.min(n++, steps.length - 1)](req);
};

const blocks = (m: any): any[] => (m && Array.isArray(m.content) ? m.content : []);

/** Every tool_use is answered in the next message, and every tool_result answers the one before. */
function assertPaired(messages: any[]): void {
  messages.forEach((m, i) => {
    if (m.role === "assistant") {
      const answered = new Set(blocks(messages[i + 1]).filter((b) => b.type === "tool_result").map((b) => b.tool_use_id));
      for (const b of blocks(m).filter((b) => b.type === "tool_use")) assert.ok(answered.has(b.id), `tool_use ${b.id} has its result in the next message\n${JSON.stringify(messages, null, 1)}`);
    } else {
      const asked = new Set(blocks(messages[i - 1]).filter((b) => b.type === "tool_use").map((b) => b.id));
      for (const b of blocks(m).filter((b) => b.type === "tool_result")) assert.ok(asked.has(b.tool_use_id), `tool_result ${b.tool_use_id} follows its tool_use\n${JSON.stringify(messages, null, 1)}`);
    }
  });
}

// ---- resume-session ------------------------------------------------------

test("resume-session: --resume ID continues that session, not the latest one", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("noted"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    const a = await w.run(["-p", "remember the word pelican"], { env });
    assert.equal(a.code, 0, a.stderr);
    const b = await w.run(["-p", "remember the word heron"], { env });
    assert.equal(b.code, 0, b.stderr);
    const idA = sessionId(a.stderr);
    assert.notEqual(idA, sessionId(b.stderr), "each run is its own session");

    const r = await w.run(["-p", "--resume", idA, "which word?"], { env });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(sessionId(r.stderr), idA, "the resumed run reports the same session");
    const sent = sentText(api.requests.at(-1));
    assert.match(sent, /remember the word pelican/);
    assert.match(sent, /noted/);
    assert.match(sent, /which word\?/);
    assert.doesNotMatch(sent, /heron/, "nothing from the other session");
  } finally {
    await api.close();
  }
});

test("resume-session: --resume with an unknown id says so and doesn't start", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("should not be asked"));
  try {
    const r = await new World().run(["-p", "--resume", "no-such-session", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /no session no-such-session/);
    assert.equal(api.requests.length, 0, "the model isn't called");
  } finally {
    await api.close();
  }
});

test("resume-session: a resumed session keeps its agent definition", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  fs.mkdirSync(path.join(w.cwd, ".freehold/agents"), { recursive: true });
  fs.writeFileSync(
    path.join(w.cwd, ".freehold/agents/birder.md"),
    "---\nname: birder\ndescription: Talks about birds\n---\nYou are the birder agent, marker AGENT-BIRDER-7.\n",
  );
  try {
    const first = await w.run(["-p", "--agent", "birder", "hello"], { env });
    assert.equal(first.code, 0, first.stderr);
    assert.match(JSON.stringify(api.requests[0].system), /AGENT-BIRDER-7/, "the agent is in the system prompt");

    const again = await w.run(["-p", "--resume", sessionId(first.stderr), "hello again"], { env });
    assert.equal(again.code, 0, again.stderr);
    assert.match(JSON.stringify(api.requests.at(-1).system), /AGENT-BIRDER-7/, "the resumed run is still the agent");
  } finally {
    await api.close();
  }
});

// ---- list-sessions -------------------------------------------------------

test("list-sessions: `freehold sessions` lists this folder's sessions; --all lists every folder's", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  const other = fs.realpathSync(fs.mkdtempSync(path.join(w.freeholdHome, "other-")));
  try {
    const here1 = sessionId((await w.run(["-p", "one"], { env })).stderr);
    const here2 = sessionId((await w.run(["-p", "two"], { env })).stderr);
    const there = sessionId((await w.run(["-p", "three", "-C", other], { env })).stderr);

    const list = await w.run(["sessions"]);
    assert.equal(list.code, 0, list.stderr);
    const lines = list.stdout.trim().split("\n");
    assert.equal(lines.length, 2, `two sessions here:\n${list.stdout}`);
    for (const id of [here1, here2]) assert.ok(lines.some((l) => l.includes(id)), `${id} is listed:\n${list.stdout}`);
    assert.doesNotMatch(list.stdout, new RegExp(there), "the other folder's session isn't listed");

    const all = await w.run(["sessions", "--all"]);
    assert.equal(all.code, 0, all.stderr);
    const allLines = all.stdout.trim().split("\n");
    for (const id of [here1, here2, there]) assert.ok(allLines.some((l) => l.includes(id)), `${id} is listed with --all:\n${all.stdout}`);
    assert.ok(allLines.some((l) => l.includes(there) && l.includes(other)), `the other session shows its folder:\n${all.stdout}`);
    assert.ok(allLines.some((l) => l.includes(here1) && l.includes(w.cwd)), `this folder's session shows its folder:\n${all.stdout}`);
  } finally {
    await api.close();
  }
});

test("list-sessions: sub-agent runs are left out unless --subagents", { timeout: 90_000 }, async () => {
  // The parent model starts a sub-agent from its shell, as the system prompt tells it to.
  const api = await fakeApi((req) => {
    if (JSON.stringify(req.messages[0]).includes("the child task")) return text("child done");
    const last = req.messages.at(-1);
    const afterTool = blocks(last).some((b) => b.type === "tool_result");
    return afterTool ? text("parent done") : bash("t1", `${sh(process.execPath)} ${sh(cli)} -p "the child task"`);
  });
  const w = new World();
  try {
    const r = await w.run(["-p", "start a sub-agent"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 80_000 });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "parent done");
    const parent = sessionId(r.stderr);
    const children = storedSessions(w).filter((id) => id !== parent);
    assert.equal(children.length, 1, `the sub-agent ran as its own session: ${storedSessions(w).join(", ")}`);
    const child = children[0];

    const list = await w.run(["sessions"]);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, new RegExp(parent));
    assert.doesNotMatch(list.stdout, new RegExp(child), "the sub-agent isn't listed");

    const withSubs = await w.run(["sessions", "--subagents"]);
    assert.equal(withSubs.code, 0, withSubs.stderr);
    assert.match(withSubs.stdout, new RegExp(parent));
    assert.match(withSubs.stdout, new RegExp(child), "--subagents lists the sub-agent");
  } finally {
    await api.close();
  }
});

// ---- session-transcript --------------------------------------------------

test("session-transcript: the context is kept in sessions/<id>/transcript.json, and the model is told where", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("a reply about pelicans"));
  const w = new World();
  try {
    const r = await w.run(["-p", "tell me about pelicans"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const file = transcriptOf(w, sessionId(r.stderr));
    assert.ok(fs.existsSync(file), `${file} exists`);
    const messages = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.ok(Array.isArray(messages), "a JSON array");
    const all = JSON.stringify(messages);
    assert.match(all, /tell me about pelicans/);
    assert.match(all, /a reply about pelicans/);
    assert.ok(JSON.stringify(api.requests[0].system).includes(file), `the system prompt names ${file}`);
  } finally {
    await api.close();
  }
});

test("session-transcript: an edit takes effect on the model's next step", { timeout: 60_000 }, async () => {
  const w = new World();
  const api = await fakeApi(
    scripted([
      () => bash("t1", editCommand(onlyTranscript(w), `m=JSON.parse(JSON.stringify(m).split("pel"+"ican").join("heron"))`)),
      () => text("done"),
    ]),
  );
  try {
    const r = await w.run(["-p", "remember the word pelican"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 2);
    const sent = sentText(api.requests[1]);
    assert.match(sent, /remember the word heron/);
    assert.doesNotMatch(sent, /pelican/);
  } finally {
    await api.close();
  }
});

test("session-transcript: --resume continues from edits made between runs", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("noted"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    const first = await w.run(["-p", "remember the word pelican"], { env });
    assert.equal(first.code, 0, first.stderr);
    const id = sessionId(first.stderr);
    const file = transcriptOf(w, id);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replaceAll("pelican", "heron"));

    const again = await w.run(["-p", "--resume", id, "which word?"], { env });
    assert.equal(again.code, 0, again.stderr);
    const sent = sentText(api.requests.at(-1));
    assert.match(sent, /remember the word heron/);
    assert.doesNotMatch(sent, /pelican/);
    assert.match(sent, /which word\?/);
  } finally {
    await api.close();
  }
});

test("session-transcript: an edit that isn't valid JSON is rejected, the model is told, and the transcript is kept", { timeout: 60_000 }, async () => {
  const w = new World();
  const api = await fakeApi(
    scripted([
      () => bash("t1", `printf 'this is not json [' > ${sh(onlyTranscript(w))}`),
      () => text("done"),
    ]),
  );
  try {
    const r = await w.run(["-p", "remember the word pelican"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 2);
    const sent = sentText(api.requests[1]);
    assert.match(sent, /transcript\.json.*not valid/, "the model is told its edit was rejected");
    assert.match(sent, /remember the word pelican/, "the earlier conversation is still there");
    const kept = JSON.parse(fs.readFileSync(onlyTranscript(w), "utf8"));
    assert.ok(Array.isArray(kept));
    assert.match(JSON.stringify(kept), /remember the word pelican/);
  } finally {
    await api.close();
  }
});

const resultOf = (messages: any[], id: string) => messages.flatMap(blocks).find((b) => b.type === "tool_result" && b.tool_use_id === id);

for (const [what, body, edited] of [
  [
    "a result without its call",
    `m.splice(m.findIndex((x)=>JSON.stringify(x).includes('"id":"t1"')),1)`,
    (messages: any[]) => assert.ok(!messages.flatMap(blocks).some((b) => b.type === "tool_use" && b.id === "t1"), "the call is gone"),
  ],
  [
    "a call without its result",
    `m.splice(m.findIndex((x)=>JSON.stringify(x).includes('"tool_use_id":"t1"')),1)`,
    (messages: any[]) => assert.doesNotMatch(JSON.stringify(resultOf(messages, "t1")?.content ?? ""), /first/, "the original result is gone"),
  ],
] as const) {
  test(`session-transcript: an edit that leaves ${what} is repaired`, { timeout: 60_000 }, async () => {
    const w = new World();
    const api = await fakeApi(
      scripted([
        () => bash("t1", "echo first"),
        () => bash("t2", editCommand(onlyTranscript(w), body)),
        () => text("done"),
      ]),
    );
    try {
      const r = await w.run(["-p", "run two commands"], { env: { ANTHROPIC_BASE_URL: api.url } });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(api.requests.length, 3, r.stderr);
      edited(api.requests[2].messages);
      assertPaired(api.requests[2].messages);
    } finally {
      await api.close();
    }
  });
}

test("session-transcript: the TUI shows when the model edited its context", { skip: noPty, timeout: 90_000 }, async () => {
  const w = new World();
  const api = await fakeApi(
    scripted([
      () => bash("t1", editCommand(onlyTranscript(w), `m=JSON.parse(JSON.stringify(m).split("pel"+"ican").join("heron"))`)),
      () => text("all done here"),
    ]),
  );
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes("Ask for a change"));
    await t.submit("remember the word pelican");
    await t.waitFor("the edit notice", () => t.text().includes("✎ The model edited its context"));
    await t.waitFor("the reply", () => t.text().includes("all done here"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
