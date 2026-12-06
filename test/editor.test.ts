import { test } from "node:test";
import assert from "node:assert/strict";
import * as E from "../src/ui/editor.js";

test("insert, move and delete", () => {
  let s = E.insert(E.empty, "hello world");
  s = E.wordLeft(s);
  assert.equal(s.cursor, 6);
  s = E.killWordBack(s);
  assert.equal(s.text, "world");
  s = E.end(s);
  s = E.backspace(s);
  assert.equal(s.text, "worl");
  s = E.home(s);
  s = E.del(s);
  assert.equal(s.text, "orl");
});

test("multi-line navigation", () => {
  let s = E.fromText("abc\nde\nfghij");
  assert.ok(E.onLastLine(s));
  s = E.vertical(s, -1);
  assert.equal(s.cursor, 6); // end of "de"
  s = E.vertical(s, -1);
  assert.equal(s.cursor, 2);
  assert.ok(E.onFirstLine(s));
  s = E.killLineFwd(s);
  assert.equal(s.text, "ab\nde\nfghij");
  s = E.vertical(E.vertical(s, 1), 1);
  s = E.killLineBack(s);
  assert.equal(s.text, "ab\nde\nhij");
});
