// Typing "/" offers the commands and skills that match (docs/keys-and-commands.md),
// driven in a pseudo-terminal. Skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { World, fakeApi, noPty as skip, sleep, type Block, type Term } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder
const opts = { skip, timeout: 90_000 };

const text = (t: string): Block[] => [{ type: "text", text: t }];

/** Write a skill under .claude/skills so it's offered as /NAME here. */
function skill(w: World, folder: string, description: string): string {
  return w.write(path.join(".claude", "skills", folder, "SKILL.md"), `---\nname: ${folder}\ndescription: ${description}\n---\nDo the thing.\n`);
}

/** The line the input box holds: the one with the cursor on it. */
const inputLine = (t: Term): string => t.frame().split("\n").find((l) => l.includes("›")) ?? "";

async function ready(t: Term): Promise<void> {
  await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
}

/**
 * The completion list: the indented `❯ /name` lines drawn under the input box.
 * Ink's frame holds only what changed, so these are read from the frame that
 * last redrew the list.
 */
function suggestions(t: Term): string[] {
  const lines = t.frame().split("\n");
  const out: string[] = [];
  for (const l of lines) {
    const m = l.match(/^\s{2,}(❯|\s)\s(\/\S+)(.*)$/);
    if (m) out.push(`${m[2]}${m[3]!.replace(/\s+$/, "")}`);
  }
  return out;
}

/**
 * The input's text, from what's on screen: after the `› ` prompt, inside the
 * input box, with the trailing padding the terminal shows removed.
 */
function typed(t: Term): string {
  const l = inputLine(t);
  const i = l.indexOf("› ");
  if (i === -1) return "";
  return l
    .slice(i + 2)
    .replace(/│\s*$/, "")
    .replace(/\s+$/, "");
}

test("slash-completion: / lists the commands and the list narrows with each character", opts, async () => {
  const t = new World().term();
  try {
    await ready(t);
    t.send("/");
    await t.waitFor("the command list", () => suggestions(t).length > 0);
    const all = suggestions(t);
    // Commands are listed, best match first; more than fit at once, and the
    // list says so.
    assert.ok(all.length > 0 && all.every((l) => l.startsWith("/")), `only commands are listed:\n${all.join("\n")}`);
    assert.ok(all.some((l) => l.startsWith("/diff")), `a command is offered:\n${all.join("\n")}`);
    assert.ok(t.frame().includes("more"), `the list says there are more:\n${t.frame()}`);
    // Narrowing: each character cuts the list down to the one command left.
    t.send("mod");
    await t.waitFor("the list to narrow to /model", () => suggestions(t).some((l) => l.startsWith("/model  switch")));
    assert.deepEqual(suggestions(t), ["/model  switch model"], `only /model is left:\n${suggestions(t).join("\n")}`);
    assert.ok(!t.frame().includes("more"), `nothing is hidden once it narrows:\n${t.frame()}`);
    assert.equal(typed(t), "/mod", `the input still holds what was typed:\n${t.frame()}`);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

test("slash-completion: the list goes away when nothing matches or the line stops starting with /", opts, async () => {
  const t = new World().term();
  try {
    await ready(t);
    t.send("/zzz");
    await t.waitFor("the input to hold /zzz", () => inputLine(t).includes("/zzz"));
    await sleep(500);
    assert.equal(suggestions(t).length, 0, `no matches are offered:\n${suggestions(t).join("\n")}`);
    // A `/` in the middle of a message isn't a command.
    t.send("\x15"); // Ctrl-U, clear the line
    t.send("ask about /model please");
    await t.waitFor("the message typed", () => inputLine(t).includes("ask about /model please"));
    await sleep(500);
    assert.equal(suggestions(t).length, 0, "a / mid-message offers nothing");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

test("slash-completion: Tab fills the match in and steps through the matches", opts, async () => {
  const t = new World().term();
  try {
    await ready(t);
    // /c matches several commands: Tab fills in one, and the next Tab the next.
    t.send("/c");
    await t.waitFor("the matches", () => suggestions(t).some((l) => l.startsWith("/clear")));
    t.send("\t");
    await t.waitFor("a match in the input", () => typed(t) === "/clear");
    assert.equal(typed(t), "/clear", `the first match is filled in:\n${t.frame()}`);
    t.send("\t");
    await t.waitFor("the next match", () => typed(t) === "/context");
    assert.equal(typed(t), "/context", `the next match is filled in:\n${t.frame()}`);
    await sleep(500);
    assert.ok(!t.text().includes("session,"), "filling in doesn't run a command");
    // A name that takes an argument is completed to "/name ", so the argument
    // can be typed next. The space is at the end of the line, where a terminal
    // doesn't show it, so type on and see where it lands.
    t.send("\x15");
    await sleep(200);
    t.send("/mo");
    // Wait for the list to be drawn before the Tab: a Tab that shares a read
    // with other keys is text, and only a Tab of its own is the Tab key.
    await t.waitFor("the matches", () => suggestions(t).some((l) => l.startsWith("/model")));
    t.send("\t");
    await t.waitFor("the Tab to fill it in", () => typed(t) === "/model");
    // The space it left is at the end of the line, where a terminal doesn't show
    // it, so type on and see where the argument lands.
    await sleep(200);
    t.send("claude-sonnet-5-5");
    await t.waitFor("the argument after the space", () => typed(t) === "/model claude-sonnet-5-5");
    assert.ok(inputLine(t).includes("/model claude-sonnet-5-5"), `Tab left a space for the argument:\n${t.frame()}`);
    // Typing ends the cycle: back to a shorter word, the list starts at its
    // first match again rather than where the last Tab left it.
    t.send("\x15");
    await sleep(200);
    t.send("/");
    await t.waitFor("the whole list again", () => suggestions(t).length > 1);
    assert.ok(suggestions(t).length > 1 && !suggestions(t)[0]!.startsWith("/context"), `the list starts at its first match:\n${suggestions(t).join("\n")}`);
    // A word that's already a whole command has nothing to complete to, so Tab
    // adds the spaces it always has.
    t.send("\x15");
    await sleep(200);
    t.send("/diff");
    await t.waitFor("the command typed", () => typed(t) === "/diff");
    t.send("\t");
    await t.waitFor("Tab to add spaces after a complete command", () => inputLine(t).includes("/diff  "));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

test("slash-completion: skills are offered as skills, in a folder where they'd run", opts, async () => {
  const w = new World();
  skill(w, "explain-this", "explain a file");
  const api = await fakeApi(() => text("ok"));
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    t.send("/explain");
    await t.waitFor("the skill to be offered", () => suggestions(t).some((l) => l.startsWith("/explain-this")));
    assert.match(suggestions(t).join("\n"), /\/explain-this\s+skill/, `the skill is marked as one:\n${suggestions(t).join("\n")}`);
    // Filling it in leaves the args to type.
    t.send("\t");
    await t.waitFor("the skill in the input", () => inputLine(t).includes("/explain-this"));
    await sleep(500);
    assert.equal(api.requests.length, 0, "nothing is sent to the model before Enter");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("slash-completion: Enter sends what's typed and doesn't run the marked match", opts, async () => {
  const api = await fakeApi(() => text("ok"));
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await ready(t);
    t.send("/frobnic"); // no such command
    await t.waitFor("the input to hold /frobnic", () => inputLine(t).includes("/frobnic"));
    await sleep(500);
    assert.equal(suggestions(t).length, 0, "nothing matches /frobnic");
    t.send("ate\r"); // finish the word and send it: Enter doesn't run the marked match
    await t.waitFor("the unknown-command notice", () => /unknown command \/frobnicate/.test(t.text()));
    await sleep(500);
    assert.equal(api.requests.length, 0, "an unknown /word isn't sent to the model");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
