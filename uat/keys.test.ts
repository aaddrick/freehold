// Keys at the TUI prompt: sending, newlines, history, line editing, queued
// messages, stopping a turn, Ctrl-D, Ctrl-O, the external editor, Ctrl-L and
// `!cmd`. Driven in a pseudo-terminal; skipped without python3. Ctrl-C quitting
// and Ctrl-B are in tui.test.ts and jobs.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, noPty as skip, sleep, uniqueTag, waitGone, waitPids, type Block, type Term } from "./harness/index.js";
import { partialApi, type PartialReply } from "./harness/partial-api.js";

const PROMPT = "Ask for a change"; // the input placeholder

const say = (text: string): Block[] => [{ type: "text", text }];
const bash = (req: any, input: Record<string, unknown>): Block => ({ type: "tool_use", id: `t${req.messages.length}`, name: "bash", input: { description: "a command", ...input } });

/** A model scripted call by call: `steps[i]` answers the i-th request; past the end it says "done". */
function scripted<R>(steps: ((req: any) => R | Promise<R>)[], fallback: () => R) {
  let n = 0;
  return (req: any) => (steps[n++] ?? fallback)(req);
}

/** A model that answers each message with `answer-N-end` (N counts from 1). */
function numbered() {
  let n = 0;
  return () => say(`answer-${++n}-end`);
}

/** What the user typed in the message the model was sent: the last text block of the last message. */
function typedIn(req: any): string {
  const content = req.messages.at(-1).content;
  if (typeof content === "string") return content;
  return content.filter((b: any) => b.type === "text").at(-1).text;
}

/** The text of a message: its text blocks and tool results. */
function textOf(msg: any): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .map((b: any) => (b.type === "text" ? b.text : b.type === "tool_result" ? (typeof b.content === "string" ? b.content : b.content.map((c: any) => c.text ?? "").join("\n")) : ""))
    .join("\n");
}

/** What's typed in the input box ("" when it shows the placeholder), or null when there's no input box. */
function input(t: Term): string | null {
  const rows = t.frame().split("\n");
  let i = -1;
  for (let k = rows.length - 1; k >= 0; k--) if (/│ › /.test(rows[k]!)) i = k;
  if (i < 0) return null;
  const lines: string[] = [];
  for (let k = i; k < rows.length && (k === i || /^\s*│   /.test(rows[k]!)); k++) {
    lines.push(rows[k]!.replace(/^\s*│ (› | {2})/, "").replace(/\s*│\s*$/, "").trimEnd());
  }
  const text = lines.join("\n");
  return text.includes(PROMPT) ? "" : text;
}

/** Press keys and wait until the input reads `expect`. */
async function press(t: Term, keys: string, expect: string): Promise<void> {
  await sleep(150); // keys run together with the previous ones in one read aren't recognized
  t.send(keys);
  await t.waitFor(`the input to read ${JSON.stringify(expect)}`, () => input(t) === expect);
}

/** Press a key that only moves the cursor (nothing to wait for on screen). */
async function move(t: Term, keys: string): Promise<void> {
  await sleep(150);
  t.send(keys);
}

type Api = { url: string; requests: any[]; close: () => Promise<void> };

/** Press Enter and return the request the model got for it. */
async function enter(t: Term, api: Api): Promise<any> {
  const n = api.requests.length;
  await sleep(200);
  t.send("\r");
  await t.waitFor("the message to reach the model", () => api.requests.length > n);
  return api.requests[n];
}

/** The TUI with a fake model, at the prompt. */
async function tui(w: World, reply: (req: any) => Block[] | Promise<Block[]>, env: Record<string, string> = {}) {
  const api = await fakeApi(reply);
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url, ...env } });
  await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
  return { api, t };
}

/** Send a message and wait for the numbered model's answer to it. */
async function exchange(t: Term, api: Api, text: string): Promise<void> {
  const n = api.requests.length + 1;
  await t.submit(text);
  await t.waitFor(`answer ${n}`, () => t.text().includes(`answer-${n}-end`));
  await t.waitFor("the turn to end", () => !t.frame().includes("Esc to stop"));
}

// ---- prompt-keys -----------------------------------------------------------

test("prompt-keys: Enter sends; Alt+Enter and Ctrl-J add a newline instead", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await press(t, "first line", "first line");
    await press(t, "\x1b\r", "first line\n");
    assert.equal(api.requests.length, 0, "Alt+Enter doesn't send");
    await press(t, "second line", "first line\nsecond line");
    await press(t, "\n", "first line\nsecond line\n");
    assert.equal(api.requests.length, 0, "Ctrl-J doesn't send");
    await press(t, "third line", "first line\nsecond line\nthird line");
    const req = await enter(t, api);
    assert.equal(typedIn(req), "first line\nsecond line\nthird line");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("prompt-keys: ↑ and ↓ move through earlier messages", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await exchange(t, api, "older message");
    await exchange(t, api, "newer message");
    await press(t, "my draft", "my draft");
    await press(t, "\x1b[A", "newer message");
    await press(t, "\x1b[A", "older message");
    await press(t, "\x1b[B", "newer message");
    await press(t, "\x1b[B", "my draft");
    await press(t, "\x1b[A", "newer message");
    await press(t, "\x1b[A", "older message");
    const req = await enter(t, api);
    assert.equal(typedIn(req), "older message");
    await t.waitFor("the answer", () => t.text().includes("answer-3-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("prompt-keys: Ctrl-R searches earlier messages and Enter takes the match", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await exchange(t, api, "alpha request");
    await exchange(t, api, "beta request");
    await sleep(150);
    t.send("\x12");
    await t.waitFor("the search prompt", () => t.frame().includes("(history search) '':"));
    await sleep(150);
    t.send("alp");
    await t.waitFor("the match", () => t.frame().includes("(history search) 'alp': alpha request"));
    await press(t, "\r", "alpha request");
    assert.equal(api.requests.length, 2, "taking the match doesn't send it");
    const req = await enter(t, api);
    assert.equal(typedIn(req), "alpha request");
    await t.waitFor("the answer", () => t.text().includes("answer-3-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("prompt-keys: Esc Esc clears the input", { skip, timeout: 90_000 }, async () => {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await press(t, "a draft to drop", "a draft to drop");
    await sleep(150);
    t.send("\x1b");
    await sleep(150);
    t.send("\x1b");
    await t.waitFor("the input cleared", () => input(t) === "");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

test("prompt-keys: ? on an empty input lists the keys; with text typed it's just a character", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    t.send("?");
    await t.waitFor("the key list", () => /Ctrl-R\s+search history/.test(t.frame()) && /Esc Esc\s+clear input/.test(t.frame()));
    assert.equal(input(t), "", "the ? isn't typed");
    await sleep(150);
    t.send("\x1b");
    await t.waitFor("the list closed", () => !/Ctrl-R\s+search history/.test(t.frame()));
    await press(t, "why", "why");
    await press(t, "?", "why?");
    assert.doesNotMatch(t.frame(), /Ctrl-R\s+search history/);
    const req = await enter(t, api);
    assert.equal(typedIn(req), "why?");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- line-editing ----------------------------------------------------------

test("line-editing: Ctrl-A/Ctrl-E go to the start and end, Ctrl-F moves right", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await press(t, "middle", "middle");
    await move(t, "\x01"); // Ctrl-A
    await press(t, "start ", "start middle");
    await move(t, "\x05"); // Ctrl-E
    await press(t, " end", "start middle end");
    await move(t, "\x01");
    await move(t, "\x06"); // Ctrl-F
    await move(t, "\x06");
    await press(t, "_", "st_art middle end");
    assert.equal(typedIn(await enter(t, api)), "st_art middle end");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

for (const [name, wordLeft, wordRight] of [
  ["Alt-B/Alt-F", "\x1bb", "\x1bf"],
  ["Ctrl-←/Ctrl-→", "\x1b[1;5D", "\x1b[1;5C"],
  ["Alt-←/Alt-→", "\x1b[1;3D", "\x1b[1;3C"],
] as const) {
  test(`line-editing: ${name} move a word left and right`, { skip, timeout: 90_000 }, async () => {
    const { api, t } = await tui(new World(), numbered());
    try {
      await press(t, "one two three", "one two three");
      await move(t, wordLeft); // before "three"
      await move(t, wordLeft); // before "two"
      await press(t, "<", "one <two three");
      await move(t, wordRight); // after "two"
      await press(t, ">", "one <two> three");
      await move(t, "\x01");
      await move(t, wordRight); // after "one"
      await press(t, "!", "one! <two> three");
      assert.equal(typedIn(await enter(t, api)), "one! <two> three");
      await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
      assert.equal(await t.quit(), 0);
    } finally {
      await t.kill();
      await api.close();
    }
  });
}

test("line-editing: Ctrl-U and Ctrl-K delete to the start and end of the line", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await press(t, "drop this keep", "drop this keep");
    await move(t, "\x1b[D");
    await move(t, "\x1b[D");
    await move(t, "\x1b[D");
    await move(t, "\x1b[D"); // before "keep"
    await press(t, "\x15", "keep"); // Ctrl-U
    await move(t, "\x05");
    await press(t, " these but not those", "keep these but not those");
    await move(t, "\x01");
    for (let i = 0; i < "keep these".length; i++) await move(t, "\x06");
    await press(t, "\x0b", "keep these"); // Ctrl-K
    assert.equal(typedIn(await enter(t, api)), "keep these");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("line-editing: Ctrl-W and Alt-Backspace delete the word before the cursor", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await press(t, "one two three", "one two three");
    await press(t, "\x17", "one two"); // Ctrl-W (leaves "one two ")
    await press(t, "four", "one two four");
    await press(t, "\x1b\x7f", "one two"); // Alt-Backspace
    await press(t, "five", "one two five");
    assert.equal(typedIn(await enter(t, api)), "one two five");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- queued-messages -------------------------------------------------------

/** A command that waits until the file `release` exists in the project folder. */
const waitForRelease = "echo waiting; while [ ! -f release ]; do sleep 0.1; done; echo released";

test("queued-messages: a message sent while working is delivered with the next tool result", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  let next: any = null;
  const { api, t } = await tui(
    w,
    scripted<Block[]>(
      [
        (r) => [bash(r, { command: waitForRelease, description: "waiting for release" })],
        (r) => {
          next = r;
          return say("got the note");
        },
      ],
      () => say("done"),
    ),
  );
  try {
    await t.submit("start working");
    await t.waitFor("the command running", () => t.frame().includes("waiting for release") && t.frame().includes("Esc to stop"));
    await t.submit("an extra note");
    await t.waitFor("the queued line", () => t.frame().includes("1 message queued for the next step"));
    await sleep(300);
    assert.equal(api.requests.length, 1, "not delivered before the tool result");
    w.write("release", "");
    await t.waitFor("the reply", () => t.text().includes("got the note"));
    const last = next.messages.at(-1);
    assert.equal(last.role, "user");
    assert.ok(last.content.some((b: any) => b.type === "tool_result" && textOf({ content: [b] }).includes("released")), "the tool result is in the same message");
    assert.ok(last.content.some((b: any) => b.type === "text" && b.text === "an extra note"), `the note rides with it:\n${JSON.stringify(last)}`);
    assert.equal(api.requests.length, 2, "no separate request for the note");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("queued-messages: ↑ on an empty input while working takes back the queued message", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  const { api, t } = await tui(
    w,
    scripted<Block[]>([(r) => [bash(r, { command: waitForRelease, description: "waiting for release" })], () => say("finished the step")], () => say("done")),
  );
  try {
    await t.submit("start working");
    await t.waitFor("the command running", () => t.frame().includes("waiting for release") && t.frame().includes("Esc to stop"));
    await t.submit("never mind this");
    await t.waitFor("the queued line", () => t.frame().includes("1 message queued for the next step"));
    await press(t, "\x1b[A", "never mind this");
    await t.waitFor("the queued line gone", () => !t.frame().includes("queued for the next step"));
    w.write("release", "");
    await t.waitFor("the reply", () => t.text().includes("finished the step"));
    await t.waitFor("the turn to end", () => !t.frame().includes("Esc to stop"));
    await sleep(500);
    assert.equal(api.requests.length, 2);
    for (const r of api.requests) assert.doesNotMatch(JSON.stringify(r.messages), /never mind this/);
    assert.equal(input(t), "never mind this", "the message stays in the input");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- stop-turn -------------------------------------------------------------

for (const [name, key] of [
  ["Esc", "\x1b"],
  ["Ctrl-C", "\x03"],
] as const) {
  test(`stop-turn: ${name} while the model writes stops the turn and keeps the partial text`, { skip, timeout: 90_000 }, async () => {
    let next: any = null;
    const api = await partialApi(
      scripted<PartialReply>(
        [
          () => ({ partial: "Here is the first half of" }),
          (r) => {
            next = r;
            return say("a fresh reply");
          },
        ],
        () => say("done"),
      ),
    );
    const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
    try {
      await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
      await t.submit("write something long");
      await t.waitFor("the partial text", () => t.frame().includes("Here is the first half of") && t.frame().includes("Esc to stop"));
      const mark = t.raw.length;
      t.send(key);
      await t.waitFor("the stop notice", () => t.text(mark).includes("stopped"));
      await t.waitFor("the turn to end", () => !t.frame().includes("Esc to stop"));
      assert.match(t.text(mark), /Here is the first half of/, "the partial text stays on screen");
      // The prompt works again, and the partial text is part of the conversation.
      await sleep(1600); // past the Ctrl-C double-press window
      await t.submit("go on");
      await t.waitFor("the next reply", () => t.text().includes("a fresh reply"));
      const assistant = next.messages.filter((m: any) => m.role === "assistant").map(textOf);
      assert.deepEqual(assistant, ["Here is the first half of"]);
      assert.equal(typedIn(next), "go on");
      assert.equal(await t.quit(), 0);
    } finally {
      await t.kill();
      await api.close();
    }
  });
}

test("stop-turn: Esc stops a running command and the prompt works again", { skip, timeout: 90_000 }, async () => {
  const tag = `sleep ${400_000 + Math.floor(Math.random() * 500_000)}`;
  const { api, t } = await tui(
    new World(),
    scripted<Block[]>([(r) => [{ type: "text", text: "Running it now." }, bash(r, { command: tag, description: "a long command" })], () => say("after the stop")], () => say("done")),
  );
  try {
    await t.submit("run the long thing");
    await t.waitFor("the command running", () => t.frame().includes("a long command") && t.frame().includes("Esc to stop"));
    await waitPids(tag, (n) => n >= 1, "the command running");
    const mark = t.raw.length;
    t.send("\x1b");
    await t.waitFor("the stop notice", () => t.text(mark).includes("stopped"));
    await t.waitFor("the turn to end", () => !t.frame().includes("Esc to stop"));
    await waitPids(tag, (n) => n === 0, "the command after Esc");
    assert.equal(api.requests.length, 1, "the turn ended without asking the model again");
    await t.submit("next message");
    await t.waitFor("the next reply", () => t.text().includes("after the stop"));
    assert.equal(typedIn(api.requests[1]), "next message");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await waitGone(tag);
  }
});

// ---- ctrl-d-quits ----------------------------------------------------------

test("ctrl-d-quits: Ctrl-D on an empty idle prompt quits with 0", { skip, timeout: 90_000 }, async () => {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    t.send("\x04");
    assert.equal(await t.exitWithin(15_000), 0, t.text().slice(-2000));
  } finally {
    await t.kill();
  }
});

test("ctrl-d-quits: while the model is working it takes two presses", { skip, timeout: 90_000 }, async () => {
  const api = await partialApi(() => ({ partial: "still writing" }));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("keep busy");
    await t.waitFor("the model working", () => t.frame().includes("still writing") && t.frame().includes("Esc to stop"));
    t.send("\x04");
    await t.waitFor("the hint", () => t.frame().includes("Ctrl-D again to stop and quit"));
    assert.equal(await t.exitWithin(200), null, "one press doesn't quit while working");
    t.send("\x04");
    assert.equal(await t.exitWithin(15_000), 0, t.text().slice(-2000));
  } finally {
    await t.kill();
    await api.close();
  }
});

test("ctrl-d-quits: with text typed, Ctrl-D deletes the character under the cursor", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await press(t, "xabc", "xabc");
    await move(t, "\x01");
    await press(t, "\x04", "abc");
    assert.equal(t.code, null, "still running");
    assert.equal(typedIn(await enter(t, api)), "abc");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- output-toggle ---------------------------------------------------------

test("output-toggle: Ctrl-O shows and hides the full output of the last command", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(
    new World(),
    scripted<Block[]>([(r) => [bash(r, { command: "for i in $(seq 1 12); do echo out-line-$i; done", description: "print twelve lines" })], () => say("printed them")], () => say("done")),
  );
  try {
    await t.submit("print some lines");
    await t.waitFor("the reply", () => t.text().includes("printed them"));
    await t.waitFor("the turn to end", () => !t.frame().includes("Esc to stop"));
    assert.match(t.text(), /print twelve lines/);
    assert.doesNotMatch(t.text(), /out-line-\d/, "collapsed: no output shown");
    await sleep(150);
    t.send("\x0f");
    await t.waitFor("the full output", () => {
      const f = t.frame();
      return Array.from({ length: 12 }, (_, i) => new RegExp(`out-line-${i + 1}\\b`)).every((re) => re.test(f));
    });
    await sleep(150);
    t.send("\x0f");
    await t.waitFor("the output hidden", () => !/out-line-\d/.test(t.frame()));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("output-toggle: Ctrl-O while a command runs shows its output so far", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  const { api, t } = await tui(
    w,
    scripted<Block[]>(
      [(r) => [bash(r, { command: `echo live-line-one; echo live-line-two; ${waitForRelease}`, description: "a slow printer" })], () => say("all done")],
      () => say("done"),
    ),
  );
  try {
    await t.submit("print slowly");
    await t.waitFor("the command running", () => t.frame().includes("a slow printer") && t.frame().includes("Esc to stop"));
    assert.doesNotMatch(t.frame(), /live-line/);
    await sleep(150);
    t.send("\x0f");
    await t.waitFor("the output so far", () => t.frame().includes("live-line-one") && t.frame().includes("live-line-two"));
    w.write("release", "");
    await t.waitFor("the reply", () => t.text().includes("all done"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- external-editor -------------------------------------------------------

/** An editor script that logs the file it was given and appends `mark` to it (a .json file is left alone). */
function editor(w: World, name: string, mark: string): { cmd: string; log: string } {
  const log = path.join(w.freeholdHome, `${name}.log`);
  const cmd = w.write(
    `${name}.sh`,
    `#!/bin/sh\necho "$1" >> '${log}'\ncase "$1" in\n  *.json) ;;\n  *) text=$(cat "$1"); printf '%s ${mark}\\n' "$text" > "$1" ;;\nesac\n`,
  );
  fs.chmodSync(cmd, 0o755);
  return { cmd, log };
}
const logged = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : []);

test("external-editor: Ctrl-G edits the input in $VISUAL, which wins over $EDITOR", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  const visual = editor(w, "visual", "edited by visual");
  const ed = editor(w, "editor", "edited by editor");
  const { api, t } = await tui(w, numbered(), { VISUAL: visual.cmd, EDITOR: ed.cmd });
  try {
    await press(t, "draft text", "draft text");
    await press(t, "\x07", "draft text edited by visual");
    assert.equal(logged(visual.log).length, 1);
    assert.deepEqual(logged(ed.log), [], "$EDITOR isn't used when $VISUAL is set");
    assert.equal(typedIn(await enter(t, api)), "draft text edited by visual");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("external-editor: Ctrl-G uses $EDITOR when $VISUAL isn't set", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  const ed = editor(w, "editor", "edited by editor");
  const { api, t } = await tui(w, numbered(), { VISUAL: "", EDITOR: ed.cmd });
  try {
    await press(t, "draft text", "draft text");
    await press(t, "\x07", "draft text edited by editor");
    assert.equal(logged(ed.log).length, 1);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("external-editor: /context opens the session's transcript in the same editor", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  const visual = editor(w, "visual", "edited by visual");
  const { api, t } = await tui(w, numbered(), { VISUAL: visual.cmd });
  try {
    await exchange(t, api, "remember this line");
    await t.submit("/context");
    await t.waitFor("the editor to run", () => logged(visual.log).length === 1);
    const file = logged(visual.log)[0]!;
    const sessions = fs.realpathSync(path.join(w.freeholdHome, "sessions"));
    assert.equal(path.dirname(path.dirname(fs.realpathSync(file))), sessions, `a session's file: ${file}`);
    assert.match(fs.readFileSync(file, "utf8"), /remember this line/, "the file is this session's transcript");
    await t.waitFor("the prompt back", () => input(t) === "");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- redraw ----------------------------------------------------------------

test("redraw: Ctrl-L clears the screen and draws the banner and prompt again", { skip, timeout: 90_000 }, async () => {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await press(t, "keep this typed", "keep this typed");
    await sleep(150);
    const mark = t.raw.length;
    t.send("\x0c");
    await t.waitFor("the screen cleared", () => t.raw.indexOf("\x1b[2J", mark) >= 0);
    const after = () => t.raw.slice(t.raw.indexOf("\x1b[2J", mark));
    await t.waitFor("the banner and prompt drawn again", () => {
      const s = after();
      return s.includes("? for shortcuts") && /› keep this typed/.test(s.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ""));
    });
    assert.equal(input(t), "keep this typed");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

// ---- shell-escape ----------------------------------------------------------

test("shell-escape: !cmd shows its output and shares it with the model; !!cmd doesn't share", { skip, timeout: 90_000 }, async () => {
  const { api, t } = await tui(new World(), numbered());
  try {
    await t.submit("!echo shared-$((40 + 2))");
    await t.waitFor("the shared command and its output", () => /\(shared with the model\)/.test(t.text()) && t.text().includes("shared-42"));
    await t.submit("!!echo private-$((50 + 5))");
    await t.waitFor("the private command and its output", () => /\(not shared\)/.test(t.text()) && t.text().includes("private-55"));
    assert.equal(api.requests.length, 0, "running a command doesn't call the model");
    await t.submit("what did I run?");
    await t.waitFor("the answer", () => t.text().includes("answer-1-end"));
    const sent = JSON.stringify(api.requests[0].messages);
    assert.match(sent, /shared-42/, "the shared output is in the next request");
    assert.doesNotMatch(sent, /private-55|private-\$/, "the unshared command is not");
    assert.equal(typedIn(api.requests[0]), "what did I run?");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
