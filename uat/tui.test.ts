// The interactive TUI, driven in a pseudo-terminal. Skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, fakeApi, noPty as skip, sleep, uniqueTag, waitGone, waitPids } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

test("ctrl-c-quits: Ctrl-C clears the input; a second Ctrl-C within the window quits with 0", { skip, timeout: 90_000 }, async () => {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    t.send("hello world");
    await t.waitFor("the typed text", () => t.frame().includes("hello world"));
    t.send("\x03");
    await t.waitFor("the quit hint with an empty input", () => {
      const f = t.frame();
      return f.includes("again to quit") && !f.includes("hello world") && f.includes(PROMPT);
    });
    t.send("\x03");
    assert.equal(await t.exitWithin(15_000), 0, `should exit 0 on the second Ctrl-C\n${t.text().slice(-2000)}`);
    assert.match(t.text(), /resume with: freehold --resume/);
  } finally {
    await t.kill();
  }
});

test("ctrl-c-quits: a second Ctrl-C after the window doesn't quit", { skip, timeout: 90_000 }, async () => {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    t.send("\x03"); // right away: this press must not reach the terminal as SIGINT
    await t.waitFor("the quit hint", () => t.frame().includes("again to quit"));
    await sleep(2500); // the window is 1.5 s
    const mark = t.raw.length;
    t.send("\x03");
    await t.waitFor("the hint again", () => t.text(mark).includes("again to quit"));
    assert.equal(await t.exitWithin(1000), null, "a late second press must not quit");
    // That late press starts a new window, so one more quits.
    t.send("\x03");
    assert.equal(await t.exitWithin(15_000), 0);
  } finally {
    await t.kill();
  }
});

test("mcp-startup: the TUI comes up at once while MCP servers connect, then shows the summary and the failure", { skip, timeout: 120_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.mcpServers({
    fast: { tag },
    slow: { tag, env: { MCP_TEST_DELAY_MS: "4000" } },
    broken: { tag, env: { MCP_TEST_FAIL: "boom: no token" } },
  });
  const t = w.term();
  try {
    // The prompt is up while the slow server is still starting, with a compact progress line.
    await t.waitFor("the prompt with MCP progress", () => {
      const f = t.frame();
      return f.includes(PROMPT) && /MCP [012]\/3 .*slow (starting…|listing tools…) \d+\.\ds/.test(f);
    });
    assert.doesNotMatch(t.text(), /MCP: \d\/3 servers connected/, "no summary while a server is still starting");
    // Typing works right away.
    t.send("draft");
    await t.waitFor("the typed text", () => t.frame().includes("draft"));
    // /mcp shows the per-server details while they connect.
    t.send("\x7f".repeat(5));
    await t.waitFor("the input cleared", () => !t.frame().includes("draft"));
    await t.submit("/mcp");
    await t.waitFor("/mcp details", () => /slow\s+(starting…|listing tools…)/.test(t.text()) && /Still starting\. Your first message waits/.test(t.text()));

    // Once all have settled: the summary with the failure, and the progress line goes away.
    await t.waitFor("the MCP summary", () => /MCP: 2\/3 servers connected, 4 tools/.test(t.text()));
    const session = t.text(t.text().lastIndexOf("MCP: 2/3 servers connected"));
    assert.match(session, /✗ broken: .*boom: no token/);
    assert.match(session, /\/mcp for details/);
    await t.waitFor("the progress line to go", () => !/MCP \d\/3 ·/.test(t.frame()));

    assert.equal(await t.quit(), 0);
    await waitGone(tag);
  } finally {
    await t.kill();
  }
});

test("mcp-startup: the first message waits for MCP servers; Esc skips them and sends it", { skip, timeout: 120_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.mcpServers({ fast: { tag }, stuck: { tag, env: { MCP_TEST_DELAY_MS: "600000" } } });
  const api = await fakeApi(() => [{ type: "text", text: "reply from the fake" }]);
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("fast connected, stuck pending", () => t.frame().includes(PROMPT) && /MCP 1\/2 · stuck starting…/.test(t.frame()));
    await t.submit("hello");
    await t.waitFor("the waiting line", () => /Waiting for MCP servers: stuck starting…/.test(t.frame()));
    await sleep(500);
    assert.equal(api.requests.length, 0, "no model call while waiting");
    t.send("\x1b");
    await t.waitFor("the reply", () => t.text().includes("reply from the fake"));
    assert.match(t.text(), /skipped stuck \(still starting\); left out of this session/);
    const names = api.requests[0].tools.map((x: any) => x.name);
    assert.deepEqual(names, ["bash", "mcp__fast__add", "mcp__fast__fail"]);

    assert.equal(await t.quit(), 0);
    await waitGone(tag);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("mcp-startup: double Ctrl-C while MCP servers connect quits promptly and leaves no server behind", { skip, timeout: 120_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.mcpServers({ fast: { tag }, stuck: { tag, env: { MCP_TEST_DELAY_MS: "600000" } } });
  const t = w.term();
  try {
    await t.waitFor("the stuck server pending", () => t.frame().includes(PROMPT) && /MCP 1\/2 · stuck starting…/.test(t.frame()));
    await waitPids(tag, (n) => n >= 2, "both servers running");
    const sent = Date.now();
    const code = await t.quit();
    assert.notEqual(code, null, `should quit promptly on the second Ctrl-C\n${t.text().slice(-2000)}`);
    assert.equal(code, 0);
    assert.ok(Date.now() - sent < 10_000);
    assert.ok(t.raw.lastIndexOf("\x1b[?25h") > t.raw.lastIndexOf("\x1b[?25l"), "the cursor is shown again");
    await waitGone(tag);
  } finally {
    await t.kill();
  }
});
