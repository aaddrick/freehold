// The command line itself: --help, unknown commands, where options may go.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi } from "./harness/index.js";

const sentText = (req: any) => JSON.stringify(req.messages);

test("cli-help: --help and -h print every form and option on stdout and exit 0", { timeout: 60_000 }, async () => {
  const w = new World();
  for (const flag of ["--help", "-h"]) {
    const r = await w.run([flag]);
    assert.equal(r.code, 0, r.stderr);
    for (const form of ["-c", "--resume ID", '-p "task"', "-p -", "--json", "sessions", "agents"]) assert.ok(r.stdout.includes(form), `${flag} lists ${form}\n${r.stdout}`);
    for (const opt of ["-m, --model", "-e, --effort", "-C, --cwd", "-a, --agent", "--no-mcp", "--no-hooks", "-q, --quiet", "--max-turns", "--max-cost"]) assert.ok(r.stdout.includes(opt), `${flag} lists ${opt}\n${r.stdout}`);
  }
  const sessions = path.join(w.freeholdHome, "sessions");
  assert.ok(!fs.existsSync(sessions) || fs.readdirSync(sessions).length === 0, "no session is started");
});

test("cli-help: an unknown command or option prints the usage on stderr and exits 2", { timeout: 60_000 }, async () => {
  const w = new World();
  for (const args of [["frobnicate"], ["--frobnicate"]]) {
    const r = await w.run(args);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /frobnicate/);
    assert.match(r.stderr, /Usage/);
    assert.equal(r.stdout, "");
  }
});

test("headless-options-anywhere: options before and after the task both apply, the rest is the task", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "ok" }]);
  try {
    const w = new World();
    const r = await w.run(["-p", "count", "-m", "claude-sonnet-4-5", "the", "pelicans", "-e", "low"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests[0].model, "claude-sonnet-4-5");
    assert.equal(api.requests[0].output_config?.effort, "low");
    assert.match(sentText(api.requests[0]), /count the pelicans/);
  } finally {
    await api.close();
  }
});
