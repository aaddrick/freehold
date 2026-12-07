// Budgets: --max-turns and --max-cost, from flags, config.json and agent
// definitions. The fake model keeps calling bash, so a limit is what ends the run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, noPty, type Block } from "./harness/index.js";

/**
 * A model that runs one more command, call after call. After 12 calls it gives
 * up and answers, so a limit that doesn't apply fails the test quickly.
 */
const endless = (req: any): Block[] =>
  req.messages.length > 24
    ? [{ type: "text", text: "gave up waiting for a limit" }]
    : [{ type: "tool_use", id: `t${req.messages.length}`, name: "bash", input: { command: "true", description: "one more step" } }];

/** The session cost from each meter line on stderr, in order. */
const meterCosts = (stderr: string) => [...stderr.matchAll(/<meter>.*?cost \$([\d.]+).*?<\/meter>/g)].map((m) => Number(m[1]));

test("budgets: --max-turns N stops a headless run after N model calls with exit 1", { timeout: 60_000 }, async () => {
  const api = await fakeApi(endless);
  try {
    const r = await new World().run(["-p", "loop", "--max-turns", "3"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 1, r.stderr.slice(-2000));
    assert.equal(api.requests.length, 3);
    assert.match(r.stderr, /max_turns \(3\) reached/);
  } finally {
    await api.close();
  }
});

test("budgets: --max-cost stops before the next model call once the session has cost that much", { timeout: 60_000 }, async () => {
  const api = await fakeApi(endless);
  try {
    const limit = 0.0025;
    const r = await new World().run(["-p", "loop", "-m", "claude-opus-5-5", "--max-cost", String(limit)], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 1, r.stderr.slice(-2000));
    assert.match(r.stderr, /max_cost_usd \(\$0\.0025\) reached/);
    const costs = meterCosts(r.stderr);
    assert.equal(costs.length, api.requests.length, "one meter per model call");
    assert.ok(costs.length >= 2, `it ran until the limit, not just one step: ${costs.join(", ")}`);
    assert.ok(costs.at(-2)! < limit, `the last call started under the limit: ${costs.join(", ")}`);
    assert.ok(costs.at(-1)! >= limit, `and the run stopped once it was reached: ${costs.join(", ")}`);
  } finally {
    await api.close();
  }
});

test("budgets: a model call that has started finishes, so a run goes over its limit by at most one step", { timeout: 60_000 }, async () => {
  const api = await fakeApi(endless);
  try {
    const r = await new World().run(["-p", "loop", "-m", "claude-opus-5-5", "--max-cost", "0.000001"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 1, r.stderr.slice(-2000));
    assert.equal(api.requests.length, 1, "the first call runs (nothing spent yet), and no second one");
    assert.match(r.stderr, /max_cost_usd .* reached/);
    const costs = meterCosts(r.stderr);
    assert.equal(costs.length, 1);
    assert.ok(costs[0]! > 0.000001, "the finished step is counted");
  } finally {
    await api.close();
  }
});

test("budgets: continuing a session that already spent its --max-cost makes no model call", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => [{ type: "text", text: "spent a little" }]);
  const w = new World();
  try {
    const first = await w.run(["-p", "spend", "-m", "claude-opus-5-5"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(api.requests.length, 1);
    const again = await w.run(["-p", "-c", "spend more", "-m", "claude-opus-5-5", "--max-cost", "0.000001"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(again.code, 1, again.stderr.slice(-2000));
    assert.match(again.stderr, /max_cost_usd .* reached/);
    assert.equal(api.requests.length, 1, "no model call for the continued run");
  } finally {
    await api.close();
  }
});

test("budgets: max_cost_usd in config.json limits a run", { timeout: 60_000 }, async () => {
  const api = await fakeApi(endless);
  try {
    const w = new World();
    fs.writeFileSync(path.join(w.freeholdHome, "config.json"), JSON.stringify({ max_cost_usd: 0.000001 }));
    const r = await w.run(["-p", "loop", "-m", "claude-opus-5-5"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 1, r.stderr.slice(-2000));
    assert.match(r.stderr, /max_cost_usd \(\$0\.000001\) reached/);
    assert.equal(api.requests.length, 1);
  } finally {
    await api.close();
  }
});

test("budgets: max_turns in config.json limits a headless run", { timeout: 60_000, todo: "issue: headless runs ignore max_turns from config.json (the built-in 1000 wins)" }, async () => {
  const api = await fakeApi(endless);
  try {
    const w = new World();
    fs.writeFileSync(path.join(w.freeholdHome, "config.json"), JSON.stringify({ max_turns: 2 }));
    const r = await w.run(["-p", "loop"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(api.requests.length, 2, "two model calls");
    assert.equal(r.code, 1, r.stderr.slice(-2000));
    assert.match(r.stderr, /max_turns \(2\) reached/);
  } finally {
    await api.close();
  }
});

test("budgets: max_turns in config.json limits a TUI turn", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await fakeApi(endless);
  const w = new World();
  fs.writeFileSync(path.join(w.freeholdHome, "config.json"), JSON.stringify({ max_turns: 2 }));
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes("Ask for a change"));
    await t.submit("loop");
    await t.waitFor("the stop notice", () => /stopped: max_turns \(2\) reached/.test(t.text()));
    assert.equal(api.requests.length, 2);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("budgets: for max_cost_usd, a flag beats an agent definition, which beats config.json", { timeout: 60_000 }, async () => {
  const api = await fakeApi(endless);
  try {
    const w = new World();
    const env = { ANTHROPIC_BASE_URL: api.url };
    fs.writeFileSync(path.join(w.freeholdHome, "config.json"), JSON.stringify({ max_cost_usd: 0.000001 }));
    fs.writeFileSync(path.join(w.cwd, "roomy.md"), "---\nname: roomy\nmax_cost_usd: 0.0025\n---\nYou have room.\n");

    const definition = await w.run(["-p", "-a", "roomy.md", "-m", "claude-opus-5-5", "loop"], { env });
    assert.equal(definition.code, 1, definition.stderr.slice(-2000));
    assert.match(definition.stderr, /max_cost_usd \(\$0\.0025\) reached/);
    const calls = api.requests.length;
    assert.ok(calls >= 2, `the definition's larger limit allows more than one call (${calls})`);

    const flag = await w.run(["-p", "-a", "roomy.md", "-m", "claude-opus-5-5", "--max-cost", "0.000002", "loop"], { env });
    assert.equal(flag.code, 1, flag.stderr.slice(-2000));
    assert.match(flag.stderr, /max_cost_usd \(\$0\.000002\) reached/);
    assert.equal(api.requests.length, calls + 1, "the flag's tiny limit allows one call");
  } finally {
    await api.close();
  }
});

test("budgets: for max_turns, a flag beats an agent definition, which beats config.json", { timeout: 60_000, todo: "issue: headless runs ignore max_turns from an agent definition (the built-in 1000 wins)" }, async () => {
  const api = await fakeApi(endless);
  try {
    const w = new World();
    const env = { ANTHROPIC_BASE_URL: api.url };
    fs.writeFileSync(path.join(w.freeholdHome, "config.json"), JSON.stringify({ max_turns: 1 }));
    fs.writeFileSync(path.join(w.cwd, "limited.md"), "---\nname: limited\nmax_turns: 2\n---\nYou are limited.\n");

    const flag = await w.run(["-p", "-a", "limited.md", "--max-turns", "3", "loop"], { env });
    assert.match(flag.stderr, /max_turns \(3\) reached/);
    assert.equal(api.requests.length, 3);

    const definition = await w.run(["-p", "-a", "limited.md", "loop"], { env });
    assert.match(definition.stderr, /max_turns \(2\) reached/);
    assert.equal(api.requests.length, 3 + 2);
  } finally {
    await api.close();
  }
});

test("budgets: in the TUI a limit stops the turn, says why, and the prompt stays usable", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await fakeApi(endless);
  const t = new World().term(["--max-turns", "1"], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes("Ask for a change"));
    await t.submit("loop");
    await t.waitFor("the stop notice", () => /stopped: max_turns \(1\) reached/.test(t.text()));
    assert.equal(api.requests.length, 1);
    await t.waitFor("the prompt again", () => t.frame().includes("Ask for a change"));
    const mark = t.raw.length;
    await t.submit("loop again");
    await t.waitFor("a second stop notice", () => /stopped: max_turns \(1\) reached/.test(t.text(mark)));
    assert.equal(api.requests.length, 2, "the next message makes one more call");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
