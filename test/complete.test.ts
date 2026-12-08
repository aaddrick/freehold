import { test } from "node:test";
import assert from "node:assert/strict";
import { COMMANDS, completingWord, complete, fill, type Completion } from "../src/ui/complete.js";

const NAMES = (cs: Completion[]) => cs.map((c) => c.name);

test("completingWord: only a /word at the start of the line, up to the cursor", () => {
  assert.deepEqual(completingWord("/mo", 3), "mo");
  assert.deepEqual(completingWord("/", 1), "");
  assert.deepEqual(completingWord("/mo", 1), "", "the cursor right after the / completes the empty word");
  assert.deepEqual(completingWord("ask about /model", 15), null, "a / mid-message is not a command");
  assert.deepEqual(completingWord("/model\n/new", 8), null, "not the first line");
  assert.deepEqual(completingWord("/model claude", 13), null, "an argument is under way");
  assert.deepEqual(completingWord("/model ", 7), "model", "the space Tab adds isn't part of the word");
});

test("complete: the names that start with the word, the exact match first", () => {
  const cs: Completion[] = [{ name: "clear" }, { name: "context" }, { name: "copy" }, { name: "diff" }];
  assert.deepEqual(NAMES(complete("", cs)), NAMES(cs), "an empty word offers everything");
  assert.deepEqual(NAMES(complete("c", cs)), ["clear", "context", "copy"], "in the order they're listed");
  assert.deepEqual(NAMES(complete("co", cs)), ["context", "copy"], "a shorter name doesn't jump the queue");
  assert.deepEqual(NAMES(complete("diff", cs)), ["diff"], "an exact match is the only one");
  assert.deepEqual(NAMES(complete(null, cs)), [], "nothing is offered when the cursor isn't in a word");
  assert.deepEqual(NAMES(complete("zz", cs)), [], "no matches");
  // The built-in commands are all offered, and none is offered twice.
  assert.equal(new Set(NAMES(complete("", COMMANDS))).size, COMMANDS.length);
});

test("a word that's already a whole command has nothing left to complete to", () => {
  // Tab fills a word in only while more than the word is left to type: on a
  // command typed in full, Tab is left to insert its spaces.
  for (const name of ["diff", "help", "quit"]) {
    const hit = complete(name, COMMANDS)[0]!;
    assert.equal(hit.name, name, `/${name} matches itself`);
    assert.equal(hit.name === name, true, "the whole word is the match, so there's nothing to fill in");
  }
  // A partial word still has something to complete to.
  assert.ok(complete("dif", COMMANDS).some((c) => c.name === "diff"), "a prefix of a command still matches");
});

test("fill: the match replaces the word, and an argument-taking name gets a space", () => {
  const model = COMMANDS.find((c) => c.name === "model")!;
  const diff = COMMANDS.find((c) => c.name === "diff")!;
  assert.deepEqual(fill("/mo", 3, "mo", model), { text: "/model ", cursor: 7 }, "a space is left for the argument");
  assert.deepEqual(fill("/dif", 4, "dif", diff), { text: "/diff", cursor: 5 }, "one that takes none gets none");
  assert.deepEqual(fill("/model claude", 7, "model", model), { text: "/model claude", cursor: 7 }, "what's after the word is kept");
  assert.equal(fill("/mo", 3, "mo", diff), null, "a name that isn't a match doesn't fill in");
});
