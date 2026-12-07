// Ctrl keys that reach the TUI in one read with the keys after them (a busy
// TUI, a fast typist, a slow link): each write below arrives as one read.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, noPty as skip } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** Type `before`, then send `together` in one write, and wait for the input to read `expected`. */
async function together(before: string, together: string, expected: string): Promise<void> {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    t.send(before);
    await t.waitFor("the typed text", () => t.frame().includes(`› ${before} `));
    t.send(together);
    await t.waitFor(`the input to read "${expected}"`, () => t.frame().includes(`› ${expected} `));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
}

test("ctrl-keys-together: Ctrl-B and the next key in one read move the cursor, then type", { skip, timeout: 90_000 }, () => together("ac", "\x02b", "abc"));

test("ctrl-keys-together: Ctrl-A and the next key in one read go to the start, then type", { skip, timeout: 90_000 }, () => together("x", "\x01y", "yx"));

test("ctrl-keys-together: several Ctrl keys and text in one read each do their part", { skip, timeout: 90_000 }, () => together("ab", "\x01>\x05<", ">ab<"));
