// The TUI banner and its logo, driven in a pseudo-terminal. Skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, noPty as skip } from "./harness/index.js";

// A background color (SGR 40–47, 100–107 or 48;…) is on when " freehold " is drawn.
const PILL_BG = /\x1b\[(?:[0-9;]*;)?(?:4[0-7]|10[0-7]|48;[0-9;]+)(?:;[0-9;]*)?m(?:\x1b\[[0-9;]*m)* freehold /;

test("banner-logo: the banner shows freehold as a colored pill with the model, effort, folder and session", { skip, timeout: 60_000 }, async () => {
  const w = new World();
  const t = w.term();
  try {
    await t.waitFor("the banner", () => t.text().includes("◖ freehold ◗"));
    assert.match(t.text(), /◖ freehold ◗ · \S+ · effort \S+/);
    assert.match(t.raw, PILL_BG, "the name should be drawn on a background color");
    assert.ok(t.text().includes(w.cwd), "the banner should show the project folder");
    assert.match(t.text(), /session \S+ · \? for shortcuts/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});

for (const [why, env] of [["NO_COLOR", { NO_COLOR: "1" }], ["TERM=dumb", { TERM: "dumb" }]] as const) {
  test(`banner-logo: with ${why} the banner shows plain freehold without the pill`, { skip, timeout: 60_000 }, async () => {
    const w = new World();
    const t = w.term([], { env });
    try {
      await t.waitFor("the banner", () => /freehold · \S+ · effort \S+/.test(t.text()));
      assert.doesNotMatch(t.text(), /[◖◗]/);
      assert.ok(t.text().includes(w.cwd), "the banner should show the project folder");
      assert.equal(await t.quit(), 0);
    } finally {
      await t.kill();
    }
  });
}
