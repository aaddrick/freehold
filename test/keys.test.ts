import { test } from "node:test";
import assert from "node:assert/strict";
import { splitCtrlKeys } from "../src/ui/keys.js";

const plain = { ctrl: false, meta: false, shift: false };
const split = (input: string) => splitCtrlKeys(input, plain).map(([i, k]) => (k.ctrl ? `^${i}` : i));

test("splitCtrlKeys leaves single keys and plain text alone", () => {
  assert.deepEqual(split("a"), ["a"]);
  assert.deepEqual(split("hello"), ["hello"]);
  const ctrlB = { ...plain, ctrl: true };
  assert.deepEqual(splitCtrlKeys("b", ctrlB), [["b", ctrlB]]);
});

test("splitCtrlKeys turns Ctrl bytes in a chunk into Ctrl keys", () => {
  assert.deepEqual(split("\x02b"), ["^b", "b"]);
  assert.deepEqual(split("x\x01y"), ["x", "^a", "y"]);
  assert.deepEqual(split("\x01>\x05<"), ["^a", ">", "^e", "<"]);
  assert.deepEqual(split("\x15\x17"), ["^u", "^w"]);
});

test("splitCtrlKeys keeps Tab, newlines and carriage returns as text", () => {
  assert.deepEqual(split("a\tb"), ["a\tb"]);
  assert.deepEqual(split("a\rb\nc"), ["a\rb\nc"]);
});

test("splitCtrlKeys keeps the other key flags and only sets ctrl", () => {
  const [[, k]] = splitCtrlKeys("\x02b", plain);
  assert.deepEqual(k, { ctrl: true, meta: false, shift: false });
});
