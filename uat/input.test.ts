// Typing into the TUI: Enter sends, paste doesn't. Skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, fakeApi, noPty as skip, sleep } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** What the user typed in a message: its last text block (the first message also carries the environment). */
const typed = (msg: any): string =>
  typeof msg.content === "string" ? msg.content : msg.content.filter((b: any) => b.type === "text").at(-1)?.text;

test("enter-submits: Enter sends even when the next keys arrive in the same read", { skip, timeout: 90_000 }, async () => {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    // Two commands, each followed by Enter, then more keys: one write, so one read.
    t.send("!echo alpha-$((6*7))\r!echo beta-$((7*8))\rdraft-$((1+1))");
    await t.waitFor("both commands' output", () => /alpha-42/.test(t.text()) && /beta-56/.test(t.text()));
    const out = t.text();
    assert.match(out, /! echo alpha-\$\(\(6\*7\)\)  \(shared with the model\)/, "the first line ran as its own command");
    assert.match(out, /! echo beta-\$\(\(7\*8\)\)  \(shared with the model\)/, "the second line ran as its own command");
    assert.doesNotMatch(out, /not found|No such file/);
    // The keys after the last Enter wait in the input, not sent.
    await t.waitFor("the trailing keys in the input", () => t.frame().includes("draft-$((1+1))"));
    await sleep(300);
    assert.doesNotMatch(t.text(), /draft-2/, "the trailing keys were not run");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

test("enter-submits: a message typed and sent in one read reaches the model whole", { skip, timeout: 90_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "reply from the fake" }]);
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    t.send("first message\rsecond");
    await t.waitFor("the reply", () => t.text().includes("reply from the fake"));
    assert.equal(typed(api.requests[0].messages.at(-1)), "first message");
    await t.waitFor("the next keys in the input", () => t.frame().includes("second"));
    t.send(" message\r");
    await t.waitFor("the second request", () => api.requests.length === 2);
    assert.equal(typed(api.requests[1].messages.at(-1)), "second message");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("enter-submits: pasted lines go into the input and wait for Enter", { skip, timeout: 90_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "reply from the fake" }]);
  const t = new World().term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.waitFor("bracketed paste turned on", () => t.raw.includes("\x1b[?2004h"));
    t.send("\x1b[200~pasted-one\rpasted-two\x1b[201~");
    await t.waitFor("both pasted lines in the input", () => t.frame().includes("pasted-one") && t.frame().includes("pasted-two"));
    await sleep(500);
    assert.equal(api.requests.length, 0, "a paste isn't sent");
    t.send("\r");
    await t.waitFor("the reply", () => t.text().includes("reply from the fake"));
    assert.equal(typed(api.requests[0].messages.at(-1)), "pasted-one\npasted-two");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
