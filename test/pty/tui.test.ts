// Drives the real CLI in a pseudo-terminal (through python3's pty module, so
// no native dependencies) and asserts on what a user would see. No network:
// the API URL points at a closed port, or at the local fake API for the one
// test that sends a message.
// Run with `npm run test:tui`; skipped when python3 isn't available.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpHome } from "../helpers.js";
import { fakeApi } from "../fixtures/fake-api.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.resolve(here, "../../src/cli.tsx");
const ptyHelper = path.join(here, "../fixtures/run-in-pty.py");
const mcpFixture = path.join(here, "../fixtures/mcp-server.ts");
// Run TypeScript with node + tsx's loader directly, so there's no wrapper process in between.
const tsxLoader = pathToFileURL(path.resolve(here, "../../node_modules/tsx/dist/loader.mjs")).href;
const home = tmpHome();

const skip =
  process.platform === "win32"
    ? "no pty on Windows"
    : spawnSync("python3", ["-c", "import pty"], { timeout: 10_000 }).status !== 0
      ? "python3 with the pty module is needed to drive the TUI"
      : false;

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]/g;
const stripAnsi = (s: string) => s.replace(ANSI, "").replace(/\r/g, "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The real CLI running in a pty. */
class Term {
  raw = "";
  code: number | null = null;
  readonly exited: Promise<number>;
  private proc: ChildProcess;

  constructor(args: string[], o: { cwd: string; home: string; rows?: number; cols?: number; env?: Record<string, string> }) {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // Ink renders only the final frame when it thinks it's in CI.
    for (const k of ["CI", "CONTINUOUS_INTEGRATION", "FREEHOLD_PARENT_SESSION", "FREEHOLD_DEPTH", "FREEHOLD_BUDGET_USD"]) delete env[k];
    Object.assign(env, {
      HOME: o.home,
      FREEHOLD_HOME: home,
      ANTHROPIC_API_KEY: "test-key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9", // nothing should be sent; if it is, it fails locally
      TERM: "xterm-256color",
      EDITOR: "true",
      ...o.env,
    });
    this.proc = spawn(
      "python3",
      [ptyHelper, String(o.rows ?? 40), String(o.cols ?? 120), "--", process.execPath, "--import", tsxLoader, cli, ...args],
      { cwd: o.cwd, env, stdio: ["pipe", "pipe", "pipe"] },
    );
    this.proc.stdout!.on("data", (b: Buffer) => (this.raw += b.toString("utf8")));
    this.proc.stderr!.on("data", (b: Buffer) => (this.raw += b.toString("utf8")));
    this.exited = new Promise((resolve) =>
      this.proc.on("exit", (code, sig) => resolve((this.code = code ?? 128 + (sig ? os.constants.signals[sig] : 0)))),
    );
  }

  /** Everything written so far, without escape codes. */
  text(from = 0): string {
    return stripAnsi(this.raw.slice(from));
  }

  /** The last complete frame Ink drew (it wraps each one in synchronized-output markers). */
  frame(): string {
    const end = this.raw.lastIndexOf("\x1b[?2026l");
    if (end < 0) return "";
    const start = this.raw.lastIndexOf("\x1b[?2026h", end);
    return stripAnsi(this.raw.slice(start, end));
  }

  send(keys: string): void {
    this.proc.stdin!.write(keys);
  }

  async waitFor(what: string, ok: () => boolean, timeoutMs = 30_000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (!ok()) {
      if (this.code !== null) assert.fail(`exited (${this.code}) while waiting for ${what}\n--- screen ---\n${this.text().slice(-3000)}`);
      if (Date.now() > until) assert.fail(`timed out waiting for ${what}\n--- screen ---\n${this.text().slice(-3000)}`);
      await sleep(50);
    }
  }

  /** Exit code, or null if still running after `ms`. */
  async exitWithin(ms: number): Promise<number | null> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
    try {
      return await Promise.race([this.exited, late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Kill the pty's whole process group (the helper does that on SIGTERM). */
  async kill(): Promise<void> {
    if (this.code === null) {
      this.proc.kill("SIGTERM");
      await this.exitWithin(5000);
    }
  }
}

function project(): { cwd: string; userHome: string } {
  const cwd = fs.mkdtempSync(path.join(home, "proj-"));
  const userHome = fs.mkdtempSync(path.join(home, "user-"));
  return { cwd: fs.realpathSync(cwd), userHome };
}

function writeConfig(servers: Record<string, { env?: Record<string, string>; tag: string }>): void {
  const mcp_servers = Object.fromEntries(
    Object.entries(servers).map(([name, s]) => [
      name,
      { command: process.execPath, args: ["--import", tsxLoader, mcpFixture, s.tag], env: s.env ?? {} },
    ]),
  );
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ mcp_servers }));
}

/** Pids of processes whose command line contains `tag`. */
function pidsWith(tag: string): Promise<number[]> {
  return new Promise((resolve, reject) =>
    execFile("ps", ["-A", "-o", "pid=,command="], { timeout: 10_000, maxBuffer: 16 << 20 }, (err, out) => {
      if (err) return reject(err);
      resolve(out.split("\n").filter((l) => l.includes(tag) && !l.includes(" ps ")).map((l) => Number(l.trim().split(/\s+/)[0])));
    }),
  );
}

const PROMPT = "Ask for a change"; // the input placeholder

test("Ctrl-C clears the input; a second Ctrl-C within the window quits with 0", { skip, timeout: 90_000 }, async () => {
  fs.rmSync(path.join(home, "config.json"), { force: true });
  const p = project();
  const t = new Term([], { cwd: p.cwd, home: p.userHome });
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

test("a second Ctrl-C after the window doesn't quit", { skip, timeout: 90_000 }, async () => {
  fs.rmSync(path.join(home, "config.json"), { force: true });
  const p = project();
  const t = new Term([], { cwd: p.cwd, home: p.userHome });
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

test("the TUI comes up at once while MCP servers connect, then shows the summary and the failure", { skip, timeout: 120_000 }, async () => {
  const tag = `mcp-tui-${process.pid}-${Date.now()}`;
  writeConfig({
    fast: { tag },
    slow: { tag, env: { MCP_TEST_DELAY_MS: "4000" } },
    broken: { tag, env: { MCP_TEST_FAIL: "boom: no token" } },
  });
  const p = project();
  const t = new Term([], { cwd: p.cwd, home: p.userHome });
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
    t.send("/mcp");
    await sleep(200);
    t.send("\r");
    await t.waitFor("/mcp details", () => /slow\s+(starting…|listing tools…)/.test(t.text()) && /Still starting\. Your first message waits/.test(t.text()));

    // Once all have settled: the summary with the failure, and the progress line goes away.
    await t.waitFor("the MCP summary", () => /MCP: 2\/3 servers connected, 4 tools/.test(t.text()));
    const session = t.text(t.text().lastIndexOf("MCP: 2/3 servers connected"));
    assert.match(session, /✗ broken: .*boom: no token/);
    assert.match(session, /\/mcp for details/);
    await t.waitFor("the progress line to go", () => !/MCP \d\/3 ·/.test(t.frame()));

    t.send("\x03");
    await t.waitFor("the quit hint", () => t.frame().includes("again to quit"));
    t.send("\x03");
    assert.equal(await t.exitWithin(15_000), 0);
    await waitGone(tag);
  } finally {
    await t.kill();
  }
});

test("the first message waits for MCP servers; Esc skips them and sends it", { skip, timeout: 120_000 }, async () => {
  const tag = `mcp-tui-${process.pid}-${Date.now()}`;
  writeConfig({ fast: { tag }, stuck: { tag, env: { MCP_TEST_DELAY_MS: "600000" } } });
  const api = await fakeApi(() => [{ type: "text", text: "reply from the fake" }]);
  const p = project();
  const t = new Term([], { cwd: p.cwd, home: p.userHome, env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("fast connected, stuck pending", () => t.frame().includes(PROMPT) && /MCP 1\/2 · stuck starting…/.test(t.frame()));
    t.send("hello");
    await sleep(200);
    t.send("\r");
    await t.waitFor("the waiting line", () => /Waiting for MCP servers: stuck starting…/.test(t.frame()));
    await sleep(500);
    assert.equal(api.requests.length, 0, "no model call while waiting");
    t.send("\x1b");
    await t.waitFor("the reply", () => t.text().includes("reply from the fake"));
    assert.match(t.text(), /skipped stuck \(still starting\); left out of this session/);
    const names = api.requests[0].tools.map((x: any) => x.name);
    assert.deepEqual(names, ["bash", "mcp__fast__add", "mcp__fast__fail"]);

    t.send("\x03");
    await t.waitFor("the quit hint", () => t.frame().includes("again to quit"));
    t.send("\x03");
    assert.equal(await t.exitWithin(15_000), 0);
    await waitGone(tag);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("double Ctrl-C while MCP servers connect quits promptly and leaves no server behind", { skip, timeout: 120_000 }, async () => {
  const tag = `mcp-tui-${process.pid}-${Date.now()}`;
  writeConfig({
    fast: { tag },
    stuck: { tag, env: { MCP_TEST_DELAY_MS: "600000" } },
  });
  const p = project();
  const t = new Term([], { cwd: p.cwd, home: p.userHome });
  try {
    await t.waitFor("the stuck server pending", () => t.frame().includes(PROMPT) && /MCP 1\/2 · stuck starting…/.test(t.frame()));
    await waitPids(tag, (n) => n >= 2, "both servers running");
    const sent = Date.now();
    t.send("\x03");
    await t.waitFor("the quit hint", () => t.frame().includes("again to quit"));
    t.send("\x03");
    const code = await t.exitWithin(10_000);
    assert.notEqual(code, null, `should quit promptly on the second Ctrl-C\n${t.text().slice(-2000)}`);
    assert.equal(code, 0);
    assert.ok(Date.now() - sent < 10_000);
    assert.ok(t.raw.lastIndexOf("\x1b[?25h") > t.raw.lastIndexOf("\x1b[?25l"), "the cursor is shown again");
    await waitGone(tag);
  } finally {
    await t.kill();
  }
});

/** Polls the process list until `ok(count)` of processes with `tag`; returns their pids. */
async function waitPids(tag: string, ok: (n: number) => boolean, what: string, timeoutMs = 10_000): Promise<number[]> {
  const until = Date.now() + timeoutMs;
  let pids = await pidsWith(tag);
  while (!ok(pids.length) && Date.now() < until) {
    await sleep(200);
    pids = await pidsWith(tag);
  }
  assert.ok(ok(pids.length), `${what}: ${pids.length} processes with ${tag}`);
  return pids;
}

/** Every MCP server process with `tag` exits (they get a few seconds to notice). */
async function waitGone(tag: string): Promise<void> {
  try {
    await waitPids(tag, (n) => n === 0, "MCP server processes left behind");
  } finally {
    for (const pid of await pidsWith(tag)) process.kill(pid, "SIGKILL");
  }
}
