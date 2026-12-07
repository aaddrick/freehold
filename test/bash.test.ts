import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import { runBash } from "../src/bash.js";

const run = (command: string) => runBash(command, { cwd: os.tmpdir(), timeoutS: 30 });

test("runBash returns all of a command's output, also from its child processes", async () => {
  for (let i = 0; i < 50; i++) {
    const r = await run("printf one; /bin/echo two; echo three >&2");
    assert.match(r.output, /one/);
    assert.match(r.output, /two/);
    assert.match(r.output, /three/);
  }
});

test("runBash keeps output written after the shell exits, while the pipes are still open", async () => {
  const r = await run("(sleep 0.1; echo late) & echo early");
  assert.match(r.output, /early/);
  assert.match(r.output, /late/);
});

test("runBash doesn't wait for a detached job that holds the pipes", async () => {
  const start = Date.now();
  const r = await run("sleep 5 & echo started");
  assert.match(r.output, /started/);
  assert.ok(Date.now() - start < 2000, `returned after ${Date.now() - start}ms`);
});
