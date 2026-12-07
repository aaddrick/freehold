import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { colorless, noColor, stripColor } from "../src/ui/color.js";

test("noColor: only a non-empty NO_COLOR turns color off", () => {
  assert.equal(noColor({ NO_COLOR: "1" }), true);
  assert.equal(noColor({ NO_COLOR: "false" }), true);
  assert.equal(noColor({ NO_COLOR: "" }), false);
  assert.equal(noColor({}), false);
});

test("stripColor drops foreground, background and extended colors", () => {
  assert.equal(stripColor("\x1b[36mhi\x1b[39m"), "hi");
  assert.equal(stripColor("\x1b[30;46m x \x1b[49;39m"), " x ");
  assert.equal(stripColor("\x1b[91;104ma\x1b[0m"), "a\x1b[0m");
  assert.equal(stripColor("\x1b[38;5;208ma\x1b[48;2;1;2;3mb"), "ab");
  assert.equal(stripColor("\x1b[38:2::1:2:3ma"), "a");
});

test("stripColor keeps styles that aren't color and other escapes", () => {
  assert.equal(stripColor("\x1b[1;36mbold\x1b[22;39m"), "\x1b[1mbold\x1b[22m");
  assert.equal(stripColor("\x1b[2;38;5;1;7mx"), "\x1b[2;7mx");
  assert.equal(stripColor("\x1b[7m \x1b[27m"), "\x1b[7m \x1b[27m");
  assert.equal(stripColor("\x1b[m\x1b[0m"), "\x1b[m\x1b[0m");
  assert.equal(stripColor("\x1b[2K\x1b[3A\x1b[?2026h"), "\x1b[2K\x1b[3A\x1b[?2026h");
});

test("colorless strips color from writes and passes the rest of the stream through", () => {
  const out = new PassThrough() as unknown as NodeJS.WriteStream;
  (out as any).columns = 99;
  let got = "";
  (out as unknown as PassThrough).on("data", (b) => (got += b));
  const s = colorless(out);
  s.write("\x1b[1;31mred\x1b[39;22m");
  assert.equal(got, "\x1b[1mred\x1b[22m");
  assert.equal(s.columns, 99);
  let resized = false;
  s.on("resize", () => (resized = true));
  out.emit("resize");
  assert.equal(resized, true);
});
