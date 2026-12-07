// Ctrl-L, /new and /resume, seen on a real terminal emulator that already has
// the user's shell output on it: that output must stay in scrollback. Driven
// in a pseudo-terminal; skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, fakeApi, noPty as skip, type Term } from "./harness/index.js";
import { replay } from "./harness/screen.js";

const rows = 30;
const cols = 100;
const PROMPT = "Ask for a change"; // the input placeholder
const banners = (t: Term, from: number) => t.raw.slice(from).split("? for shortcuts").length - 1;

/** Each way to redraw or switch sessions, and how to tell it has happened. */
const actions: [string, (t: Term) => Promise<void>][] = [
  ["Ctrl-L", async (t) => {
    const mark = t.raw.length;
    t.send("\x0c");
    await t.waitFor("the banner drawn again", () => banners(t, mark) > 0);
  }],
  ["/new", async (t) => {
    const mark = t.raw.length;
    await t.submit("/new");
    await t.waitFor("the new session's banner", () => banners(t, mark) > 0);
  }],
  ["/resume", async (t) => {
    const mark = t.raw.length;
    await t.submit("/resume");
    await t.waitFor("the resume list", () => t.frame().includes("remember the word pelican"));
    t.send("pelican");
    await t.waitFor("the filter", () => t.frame().includes("filter: pelican"));
    t.send("\r");
    await t.waitFor("the resumed session's banner", () => t.text(mark).includes("resumed session"));
  }],
];

for (const [what, act] of actions) {
  test(`keep-scrollback: ${what} keeps the shell output from before freehold started in scrollback`, { skip, timeout: 60_000 }, async () => {
    const shell = [...Array.from({ length: 50 }, (_, i) => `shell-line-${i + 1}`), "$ freehold"];
    const api = await fakeApi(() => [{ type: "text", text: "noted" }]);
    const w = new World();
    const env = { ANTHROPIC_BASE_URL: api.url };
    const earlier = await w.run(["-p", "remember the word pelican"], { env });
    assert.equal(earlier.code, 0, earlier.stderr);
    const t = w.term([], { rows, cols, env });
    try {
      await t.waitFor("the banner", () => /session \S+ · \? for shortcuts/.test(t.text()) && t.frame().includes(PROMPT));
      await act(t);
      await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
      const { scrollback } = await replay(t.raw, { rows, cols, before: shell.join("\r\n") + "\r\n" });
      const kept = scrollback.filter((l) => l.trim());
      assert.deepEqual(kept.slice(0, shell.length), shell, `the shell output should still be in scrollback after ${what}, in order`);
      assert.equal(await t.quit(), 0);
    } finally {
      await t.kill();
      await api.close();
    }
  });
}
