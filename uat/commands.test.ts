// Slash commands in the interactive TUI (docs/keys-and-commands.md), driven in
// a pseudo-terminal. Skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { World, cli, fakeApi, noPty as skip, sleep, type Block, type Term } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder
const opts = { skip, timeout: 90_000 };

const text = (t: string): Block[] => [{ type: "text", text: t }];
const bash = (id: string, command: string): Block[] => [{ type: "tool_use", id, name: "bash", input: { command, description: "run the command" } }];
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sentText = (req: any) => JSON.stringify(req.messages);
const blocks = (m: any): any[] => (m && Array.isArray(m.content) ? m.content : []);

/** A model that answers request n with steps[n] (the last one repeats). */
const scripted = (steps: ((req: any) => Block[])[]) => {
  let n = 0;
  return (req: any) => steps[Math.min(n++, steps.length - 1)](req);
};

/** The session id a headless run reports on stderr. */
function headlessId(stderr: string): string {
  const id = stderr.match(/^done .* · session (\S+)$/m)?.[1];
  assert.ok(id, `a session id on stderr:\n${stderr}`);
  return id;
}

/** The id in the latest banner ("session ID" or "resumed session ID"). */
function bannerId(t: Term): string {
  const ids = [...t.text().matchAll(/session (\S+) · \? for shortcuts/g)];
  assert.ok(ids.length, `a banner with the session id:\n${t.text().slice(-2000)}`);
  return ids.at(-1)![1];
}

/** The footer line under the input (model · effort · ctx …). */
const footer = (t: Term) => t.frame().split("\n").find((l) => / · ctx /.test(l)) ?? "";

async function ready(t: Term): Promise<void> {
  await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
}

/** Send a message and wait for the reply to be on screen and the prompt idle again. */
async function ask(t: Term, api: { requests: any[] }, line: string, reply: string): Promise<void> {
  const before = api.requests.length;
  const mark = t.raw.length;
  await t.submit(line);
  await t.waitFor(`the reply to "${line}"`, () => api.requests.length > before && t.text(mark).includes(reply) && t.frame().includes(PROMPT));
}

/** Run a slash command and wait for `what` to show up after it. */
async function command(t: Term, line: string, ok: (since: string) => boolean, what = line): Promise<void> {
  const mark = t.raw.length;
  await t.submit(line);
  await t.waitFor(what, () => ok(t.text(mark)));
}

// ---- model-command -------------------------------------------------------

test("model-command: /model ID switches the model for the next request and the footer shows it", opts, async () => {
  const api = await fakeApi(() => text("ok"));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    await ask(t, api, "first", "ok");
    assert.equal(api.requests[0].model, "claude-opus-5-5");
    await command(t, "/model claude-sonnet-5-5", (s) => s.includes("model: claude-sonnet-5-5"));
    await t.waitFor("the footer to show the model", () => footer(t).includes("claude-sonnet-5-5"));
    await ask(t, api, "second", "ok");
    assert.equal(api.requests.at(-1).model, "claude-sonnet-5-5");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("model-command: /model with no id opens a picker; the picked model is used", opts, async () => {
  const api = await fakeApi(() => text("ok"));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    await t.submit("/model");
    await t.waitFor("the model picker", () => /Model/.test(t.frame()) && t.frame().includes("claude-haiku-5-5") && t.frame().includes("claude-opus-5-5"));
    t.send("haiku");
    await t.waitFor("the filter", () => t.frame().includes("filter: haiku"));
    t.send("\r");
    await t.waitFor("the switch", () => t.text().includes("model: claude-haiku-5-5") && footer(t).includes("claude-haiku-5-5"));
    await ask(t, api, "hello", "ok");
    assert.equal(api.requests.at(-1).model, "claude-haiku-5-5");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("model-command: Alt-P opens the model picker", opts, async () => {
  const api = await fakeApi(() => text("ok"));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    t.send("\x1bp");
    await t.waitFor("the model picker", () => t.frame().includes("claude-sonnet-5-5") && t.frame().includes("claude-haiku-5-5"));
    t.send("sonnet-5-5");
    await t.waitFor("the filter", () => t.frame().includes("filter: sonnet-5-5"));
    t.send("\r");
    await t.waitFor("the switch", () => t.text().includes("model: claude-sonnet-5-5") && footer(t).includes("claude-sonnet-5-5"));
    await ask(t, api, "hello", "ok");
    assert.equal(api.requests.at(-1).model, "claude-sonnet-5-5");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("model-command: /effort LEVEL changes the effort sent; /effort with no level offers the levels", opts, async () => {
  const api = await fakeApi(() => text("ok"));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    await ask(t, api, "first", "ok");
    assert.equal(api.requests[0].output_config?.effort, "high", "the default effort");
    await command(t, "/effort low", (s) => s.includes("effort: low"));
    await t.waitFor("the footer to show the effort", () => / · low · ctx /.test(footer(t)));
    await ask(t, api, "second", "ok");
    assert.equal(api.requests.at(-1).output_config?.effort, "low");

    await t.submit("/effort");
    await t.waitFor("the effort picker", () => {
      const f = t.frame();
      return ["low", "medium", "high", "xhigh", "max"].every((x) => f.includes(x)) && f.includes("Reasoning effort");
    });
    t.send("max");
    await t.waitFor("the filter", () => t.frame().includes("filter: max"));
    t.send("\r");
    await t.waitFor("the switch", () => t.text().includes("effort: max") && / · max · ctx /.test(footer(t)));
    await ask(t, api, "third", "ok");
    assert.equal(api.requests.at(-1).output_config?.effort, "max");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("model-command: /thinking toggles showing the thinking text", opts, async () => {
  let n = 0;
  const api = await fakeApi(() => {
    n++;
    return [{ type: "thinking", thinking: `pondering-number-${n}` }, { type: "text", text: `answer-${n}` }];
  });
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    await ask(t, api, "one", "answer-1");
    assert.doesNotMatch(t.text(), /pondering-number-1/, "hidden at first");

    await command(t, "/thinking", (s) => s.includes("thinking text shown"));
    await ask(t, api, "two", "answer-2");
    await t.waitFor("the thinking text", () => t.text().includes("pondering-number-2"));

    await command(t, "/thinking", (s) => s.includes("thinking text hidden"));
    await ask(t, api, "three", "answer-3");
    await sleep(500);
    assert.doesNotMatch(t.text(), /pondering-number-3/, "hidden again");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- status-command ------------------------------------------------------

for (const cmd of ["/status", "/usage"]) {
  test(`status-command: ${cmd} shows the session id, model, effort, tokens and cost`, opts, async () => {
    const api = await fakeApi(() => text("ok"));
    const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
    try {
      await ready(t);
      const id = bannerId(t);
      await ask(t, api, "hello", "ok");
      const mark = t.raw.length;
      await command(t, cmd, (s) => /cost\s+\$\d/.test(s) && /tokens\s+\S+ in/.test(s) && s.includes(id), "the status");
      const out = t.text(mark);
      assert.match(out, new RegExp(`session\\s+${id}`));
      assert.match(out, /model\s+claude-opus-5-5 · effort high/);
      assert.match(out, /tokens\s+\S+ in .* \S+ out/);
      assert.match(out, /cost\s+\$\d+\.\d+/);
      assert.equal(await t.quit(), 0);
    } finally {
      await t.kill();
      await api.close();
    }
  });
}

// ---- resume-picker -------------------------------------------------------

test("resume-picker: /resume lists this folder's sessions, Ctrl-A all folders, and picking one continues it", opts, async () => {
  const api = await fakeApi(() => text("noted"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  const other = fs.realpathSync(fs.mkdtempSync(path.join(w.freeholdHome, "other-")));
  const t0 = await w.run(["-p", "remember the word pelican"], { env });
  assert.equal(t0.code, 0, t0.stderr);
  const pelican = headlessId(t0.stderr);
  const t1 = await w.run(["-p", "remember the word heron", "-C", other], { env });
  assert.equal(t1.code, 0, t1.stderr);
  const t = w.term([], { env });
  try {
    await ready(t);
    await t.submit("/resume");
    await t.waitFor("the resume list", () => t.frame().includes("remember the word pelican"));
    assert.doesNotMatch(t.frame(), /heron/, "the other folder's session isn't listed");

    t.send("\x01"); // Ctrl-A
    await t.waitFor("all folders", () => t.frame().includes("remember the word heron") && t.frame().includes("remember the word pelican"));
    assert.ok(t.frame().includes(other), "the other session shows its folder");
    t.send("\x01");
    await t.waitFor("this folder again", () => t.frame().includes("remember the word pelican") && !t.frame().includes("heron"));

    t.send("pelican");
    await t.waitFor("the filter", () => t.frame().includes("filter: pelican"));
    t.send("\r");
    await t.waitFor("the resumed session", () => t.text().includes(`resumed session ${pelican}`) && t.frame().includes(PROMPT));
    const before = api.requests.length;
    await ask(t, api, "which word?", "noted");
    assert.equal(api.requests.length, before + 1);
    const sent = sentText(api.requests.at(-1));
    assert.match(sent, /remember the word pelican/);
    assert.match(sent, /which word\?/);
    assert.doesNotMatch(sent, /heron/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("resume-picker: Ctrl-D moves the selected session and its sub-agent sessions to the trash", { ...opts, timeout: 120_000 }, async () => {
  // The parent model starts a sub-agent from its shell, as the system prompt tells it to.
  const api = await fakeApi((req) => {
    const first = JSON.stringify(req.messages[0]);
    if (first.includes("the child task")) return text("child done");
    if (first.includes("keep this session")) return text("kept");
    const afterTool = blocks(req.messages.at(-1)).some((b) => b.type === "tool_result");
    return afterTool ? text("parent done") : bash("t1", `${sh(process.execPath)} ${sh(cli)} -p "the child task"`);
  });
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  const sessions = path.join(w.freeholdHome, "sessions");
  const trash = path.join(w.freeholdHome, "trash");
  const r = await w.run(["-p", "start a sub-agent"], { env, timeoutMs: 80_000 });
  assert.equal(r.code, 0, r.stderr);
  const parent = headlessId(r.stderr);
  const k = await w.run(["-p", "keep this session"], { env });
  assert.equal(k.code, 0, k.stderr);
  const keep = headlessId(k.stderr);
  const children = fs.readdirSync(sessions).filter((id) => id !== parent && id !== keep);
  assert.equal(children.length, 1, `the sub-agent ran as its own session: ${fs.readdirSync(sessions).join(", ")}`);
  const child = children[0];

  const t = w.term([], { env });
  try {
    await ready(t);
    await t.submit("/resume");
    await t.waitFor("the resume list", () => t.frame().includes("start a sub-agent") && t.frame().includes("keep this session"));
    t.send("sub-agent");
    await t.waitFor("the filter", () => t.frame().includes("filter: sub-agent"));
    t.send("\x04"); // Ctrl-D
    await t.waitFor("the session to leave the list", () => !t.frame().includes("start a sub-agent"));

    assert.ok(fs.existsSync(path.join(trash, parent)), "the session is in the trash");
    assert.ok(fs.existsSync(path.join(trash, child)), "its sub-agent session went with it");
    assert.ok(!fs.existsSync(path.join(sessions, parent)), "the session is gone from sessions/");
    assert.ok(!fs.existsSync(path.join(sessions, child)), "the sub-agent session is gone from sessions/");
    assert.ok(fs.existsSync(path.join(sessions, keep)), "the other session stays");
    assert.ok(!fs.existsSync(path.join(trash, keep)));

    t.send("\x1b");
    await t.waitFor("the picker to close", () => t.frame().includes(PROMPT));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- new-session-command -------------------------------------------------

for (const cmd of ["/new", "/clear"]) {
  test(`new-session-command: ${cmd} starts a new session without the earlier conversation`, opts, async () => {
    const api = await fakeApi(() => text("noted"));
    const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
    try {
      await ready(t);
      const first = bannerId(t);
      await ask(t, api, "remember the word pelican", "noted");
      assert.match(sentText(api.requests[0]), /pelican/);
      const mark = t.raw.length;
      await t.submit(cmd);
      await t.waitFor("a new banner", () => /session \S+ · \? for shortcuts/.test(t.text(mark)) && t.frame().includes(PROMPT));
      const second = bannerId(t);
      assert.notEqual(second, first, "a new session id");
      await ask(t, api, "which word?", "noted");
      const sent = sentText(api.requests.at(-1));
      assert.match(sent, /which word\?/);
      assert.doesNotMatch(sent, /pelican/, "none of the earlier conversation");
      assert.equal(await t.quit(), 0);
    } finally {
      await t.kill();
      await api.close();
    }
  });
}

// ---- rename-command ------------------------------------------------------

test("rename-command: /rename TITLE shows in `freehold sessions` and the /resume list", opts, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  const t = w.term([], { env });
  let id = "";
  try {
    await ready(t);
    id = bannerId(t);
    await ask(t, api, "hello there", "ok");
    await command(t, "/rename Pelican field notes", (s) => s.includes("renamed: Pelican field notes"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
  const t2 = w.term([], { env });
  try {
    const list = await w.run(["sessions"]);
    assert.equal(list.code, 0, list.stderr);
    assert.ok(list.stdout.split("\n").some((l) => l.includes(id) && l.includes("Pelican field notes")), `the title is listed:\n${list.stdout}`);

    await ready(t2);
    await t2.submit("/resume");
    await t2.waitFor("the title in the resume list", () => t2.frame().includes("Pelican field notes"));
    t2.send("\x1b");
    await t2.waitFor("the picker to close", () => t2.frame().includes(PROMPT));
    assert.equal(await t2.quit(), 0);
  } finally {
    await t2.kill();
    await api.close();
  }
});

// ---- copy-command --------------------------------------------------------

test("copy-command: /copy puts the last reply on the clipboard", opts, async () => {
  const api = await fakeApi(scripted([() => text("the first reply"), () => text("the reply to copy")]));
  const w = new World();
  // Stand-in clipboard tools (pbcopy on macOS, wl-copy/xclip/xsel elsewhere) that save what they get.
  const bin = path.join(w.freeholdHome, "bin");
  const clip = path.join(w.freeholdHome, "clipboard.txt");
  fs.mkdirSync(bin);
  for (const name of ["pbcopy", "wl-copy", "xclip", "xsel"]) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\ncat > ${sh(clip)}\n`, { mode: 0o755 });
  }
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` } });
  try {
    await ready(t);
    await ask(t, api, "one", "the first reply");
    await ask(t, api, "two", "the reply to copy");
    await command(t, "/copy", (s) => s.includes("copied the last reply"));
    assert.equal(fs.readFileSync(clip, "utf8").trim(), "the reply to copy");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- export-command ------------------------------------------------------

test("export-command: /export FILE writes the conversation; /export alone uses freehold-<id>.md", opts, async () => {
  const api = await fakeApi(() => text("pelicans are large water birds"));
  const w = new World();
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    const id = bannerId(t);
    await ask(t, api, "tell me about pelicans", "pelicans are large water birds");

    await command(t, "/export notes.md", (s) => /exported to/.test(s));
    const named = path.join(w.cwd, "notes.md");
    assert.ok(fs.existsSync(named), `${named} exists`);
    const md = fs.readFileSync(named, "utf8");
    assert.match(md, /tell me about pelicans/);
    assert.match(md, /pelicans are large water birds/);

    await command(t, "/export", (s) => /exported to/.test(s));
    const fallback = path.join(w.cwd, `freehold-${id}.md`);
    assert.ok(fs.existsSync(fallback), `${fallback} exists: ${fs.readdirSync(w.cwd).join(", ")}`);
    const md2 = fs.readFileSync(fallback, "utf8");
    assert.match(md2, /tell me about pelicans/);
    assert.match(md2, /pelicans are large water birds/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- diff-command --------------------------------------------------------

test("diff-command: /diff shows the files changed in the git repository, without asking the model", opts, async () => {
  const api = await fakeApi(() => text("should not be asked"));
  const w = new World();
  const git = (...args: string[]) => {
    const r = spawnSync("git", ["-c", "user.name=UAT", "-c", "user.email=uat@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: w.cwd, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q");
  w.write("birds.txt", "pelican\nheron\n");
  git("add", "birds.txt");
  git("commit", "-q", "-m", "birds");
  w.write("birds.txt", "pelican\nheron\nstork\nibis\n");
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    await command(t, "/diff", (s) => /birds\.txt\s*\|\s*2 \+\+/.test(s) && /1 file changed, 2 insertions/.test(s), "the diff stat");
    await sleep(500);
    assert.equal(api.requests.length, 0, "nothing is sent to the model");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- help-command --------------------------------------------------------

test("help-command: /help lists the commands and the keys", opts, async () => {
  const t = new World().term();
  try {
    await ready(t);
    const mark = t.raw.length;
    await command(t, "/help", (s) => s.includes("Keys") && s.includes("Ctrl-R"), "the help");
    const out = t.text(mark);
    for (const c of ["/model", "/effort", "/thinking", "/context", "/status", "/resume", "/new", "/rename", "/copy", "/export", "/diff", "/jobs", "/mcp", "/skills", "/hooks", "/agents", "/quit"]) {
      assert.ok(out.includes(c), `${c} is listed`);
    }
    for (const k of ["Enter", "Esc", "Ctrl-C", "Ctrl-O", "Ctrl-G", "Alt-P", "Ctrl-B", "Ctrl-L", "Ctrl-D"]) {
      assert.ok(out.includes(k), `${k} is listed`);
    }
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

// ---- quit-command --------------------------------------------------------

for (const cmd of ["/quit", "/exit"]) {
  test(`quit-command: ${cmd} quits with 0 and prints how to resume`, opts, async () => {
    const t = new World().term();
    try {
      await ready(t);
      const id = bannerId(t);
      await t.submit(cmd);
      assert.equal(await t.exitWithin(15_000), 0, `should exit 0\n${t.text().slice(-2000)}`);
      assert.ok(t.text().includes(`resume with: freehold --resume ${id}`), t.text().slice(-1000));
    } finally {
      await t.kill();
    }
  });
}

test("quit-command: after /new the resume hint names the new session", opts, async () => {
  const t = new World().term();
  try {
    await ready(t);
    const first = bannerId(t);
    const mark = t.raw.length;
    await t.submit("/new");
    await t.waitFor("a new banner", () => /session \S+ · \? for shortcuts/.test(t.text(mark)) && t.frame().includes(PROMPT));
    const second = bannerId(t);
    assert.notEqual(second, first);
    await t.submit("/quit");
    assert.equal(await t.exitWithin(15_000), 0);
    assert.ok(t.text().includes(`resume with: freehold --resume ${second}`), t.text().slice(-1000));
  } finally {
    await t.kill();
  }
});

test("quit-command: after /resume the resume hint names the resumed session", opts, async () => {
  const api = await fakeApi(() => text("noted"));
  const w = new World();
  const env = { ANTHROPIC_BASE_URL: api.url };
  const t0 = await w.run(["-p", "remember the word pelican"], { env });
  assert.equal(t0.code, 0, t0.stderr);
  const pelican = headlessId(t0.stderr);
  const t = w.term([], { env });
  try {
    await ready(t);
    const first = bannerId(t);
    assert.notEqual(first, pelican);
    await t.submit("/resume");
    await t.waitFor("the resume list", () => t.frame().includes("remember the word pelican"));
    t.send("pelican");
    await t.waitFor("the filter", () => t.frame().includes("filter: pelican"));
    t.send("\r");
    await t.waitFor("the resumed session", () => t.text().includes(`resumed session ${pelican}`) && t.frame().includes(PROMPT));
    await t.submit("/quit");
    assert.equal(await t.exitWithin(15_000), 0);
    assert.ok(t.text().includes(`resume with: freehold --resume ${pelican}`), t.text().slice(-1000));
    assert.ok(!t.text().includes(`resume with: freehold --resume ${first}`), "the starting session isn't named");
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- ctrl-c-quits (after a session switch) --------------------------------

test("ctrl-c-quits: after /new the resume hint names the new session", opts, async () => {
  const t = new World().term();
  try {
    await ready(t);
    const first = bannerId(t);
    const mark = t.raw.length;
    await t.submit("/new");
    await t.waitFor("a new banner", () => /session \S+ · \? for shortcuts/.test(t.text(mark)) && t.frame().includes(PROMPT));
    const second = bannerId(t);
    assert.notEqual(second, first);
    t.send("\x03");
    await t.waitFor("the quit hint", () => t.frame().includes("again to quit"));
    t.send("\x03");
    assert.equal(await t.exitWithin(15_000), 0);
    assert.ok(t.text().includes(`resume with: freehold --resume ${second}`), t.text().slice(-1000));
  } finally {
    await t.kill();
  }
});

// ---- unknown-command -----------------------------------------------------

test("unknown-command: an unknown /word isn't sent to the model and is called unknown", opts, async () => {
  const api = await fakeApi(() => text("should not be asked"));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    await command(t, "/frobnicate the widgets", (s) => /unknown command \/frobnicate/.test(s), "the unknown-command notice");
    await sleep(1000);
    assert.equal(api.requests.length, 0, "no request is made");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
