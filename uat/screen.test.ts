// What the terminal shows when the TUI starts: freehold's output replayed on a
// real terminal emulator that already has the user's shell output on it.
// Driven in a pseudo-terminal; skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, noPty as skip } from "./harness/index.js";
import { replay } from "./harness/screen.js";

const rows = 30;
const cols = 100;

for (const [why, count] of [["a full screen", 50], ["a few lines", 3]] as const) {
  test(`clear-screen-on-start: with ${why} of shell output, the banner starts at the top and the output moves to scrollback`, { skip, timeout: 60_000 }, async () => {
    const shell = [...Array.from({ length: count }, (_, i) => `shell-line-${i + 1}`), "$ freehold"];
    const t = new World().term([], { rows, cols });
    try {
      await t.waitFor("the banner", () => /session \S+ · \? for shortcuts/.test(t.text()));
      const { scrollback, viewport } = await replay(t.raw, { rows, cols, before: shell.join("\r\n") + "\r\n" });
      const top = `the banner should start on the top row, got:\n${viewport.join("\n")}`;
      assert.match(viewport[0], /^╭─/, top);
      assert.match(viewport[1], /freehold\b.* · effort /, top);
      assert.ok(!viewport.some((l) => l.includes("shell-line") || l.includes("$ freehold")), "the shell output should be off the screen");
      const kept = scrollback.filter((l) => l.trim());
      assert.deepEqual(kept.slice(0, shell.length), shell, "the shell output should be in scrollback, in order, with nothing erased");
      assert.equal(await t.quit(), 0);
    } finally {
      await t.kill();
    }
  });
}
