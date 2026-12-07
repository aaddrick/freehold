// The UAT harness: drives the built CLI (dist/cli.js) from the outside, the way
// a user does. Nothing here may import from src/. The model is a local HTTP
// server (fake-api.ts) reached through ANTHROPIC_BASE_URL, MCP servers are real
// processes (mcp-server.ts), and the TUI runs in a real pseudo-terminal
// (run-in-pty.py). See docs/uat.md.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export { fakeApi, type Block } from "./fake-api.js";
export { fakeOpenAI } from "./fake-openai.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
export const cli = path.join(root, "dist/cli.js");
const ptyHelper = path.join(here, "run-in-pty.py");
const mcpFixture = path.join(here, "mcp-server.ts");
const tsxLoader = pathToFileURL(path.join(root, "node_modules/tsx/dist/loader.mjs")).href;

if (!fs.existsSync(cli)) throw new Error(`${cli} is missing: run \`npm run build\` first (npm run test:uat does)`);

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Why TUI tests can't run here, or false. */
export const noPty =
  process.platform === "win32"
    ? "no pty on Windows"
    : spawnSync("python3", ["-c", "import pty"], { timeout: 10_000 }).status !== 0
      ? "python3 with the pty module is needed to drive the TUI"
      : false;

/** A fresh user: its own FREEHOLD_HOME, HOME and project folder. */
export class World {
  readonly freeholdHome = fs.mkdtempSync(path.join(os.tmpdir(), "freehold-uat-"));
  readonly home = fs.mkdtempSync(path.join(this.freeholdHome, "user-"));
  readonly cwd = fs.realpathSync(fs.mkdtempSync(path.join(this.freeholdHome, "proj-")));

  /** The environment a user's shell would have: none of the runner's freehold state. */
  env(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      // CI makes Ink draw only the final frame; FREEHOLD_* would make the CLI think it's a sub-agent.
      if (!k.startsWith("FREEHOLD_") && !["CI", "CONTINUOUS_INTEGRATION", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY"].includes(k)) env[k] = v;
    }
    return {
      ...env,
      HOME: this.home,
      FREEHOLD_HOME: this.freeholdHome,
      ANTHROPIC_API_KEY: "test-key",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9", // nothing listens: a stray model call fails fast
      TERM: "xterm-256color",
      EDITOR: "true",
      ...extra,
    };
  }

  /** Configure MCP servers that run the fake MCP server; `tag` marks their processes. */
  mcpServers(servers: Record<string, { tag: string; env?: Record<string, string> }>): void {
    const mcp_servers = Object.fromEntries(
      Object.entries(servers).map(([name, s]) => [
        name,
        { command: process.execPath, args: ["--import", tsxLoader, mcpFixture, s.tag], env: s.env ?? {} },
      ]),
    );
    fs.writeFileSync(path.join(this.freeholdHome, "config.json"), JSON.stringify({ mcp_servers }));
  }

  /** Merge settings into the user's config.json (top-level keys replace what's there). */
  configure(settings: Record<string, unknown>): void {
    const file = path.join(this.freeholdHome, "config.json");
    const current = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    fs.writeFileSync(file, JSON.stringify({ ...current, ...settings }));
  }

  /** Write a file, creating its folders; a relative path is inside the project folder. */
  write(file: string, content: string): string {
    const full = path.resolve(this.cwd, file);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  }

  /** Run the CLI to completion without a terminal (headless use). */
  run(args: string[], o: { input?: string; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<Run> {
    return new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [cli, ...args], { cwd: this.cwd, env: this.env(o.env), stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (b) => (stdout += b));
      p.stderr.on("data", (b) => (stderr += b));
      p.stdin.end(o.input ?? "");
      const timer = setTimeout(() => {
        p.kill("SIGKILL");
        reject(new Error(`freehold ${args.join(" ")} didn't finish\n--- stderr ---\n${stderr}`));
      }, o.timeoutMs ?? 60_000);
      p.on("exit", (code, sig) => {
        clearTimeout(timer);
        resolve({ code: code ?? 128 + (sig ? os.constants.signals[sig] : 0), stdout, stderr });
      });
    });
  }

  /** Start the CLI without a terminal and return the process (for signals). */
  start(args: string[], o: { env?: Record<string, string> } = {}): ChildProcess {
    return spawn(process.execPath, [cli, ...args], { cwd: this.cwd, env: this.env(o.env), stdio: ["pipe", "pipe", "pipe"] });
  }

  /** Start the interactive TUI in a pseudo-terminal. */
  term(args: string[] = [], o: { env?: Record<string, string>; rows?: number; cols?: number } = {}): Term {
    return new Term(args, this, o);
  }
}

export type Run = { code: number; stdout: string; stderr: string };

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]/g;
export const stripAnsi = (s: string) => s.replace(ANSI, "").replace(/\r/g, "");

/** The CLI running in a pseudo-terminal. */
export class Term {
  raw = "";
  code: number | null = null;
  readonly exited: Promise<number>;
  private proc: ChildProcess;

  constructor(args: string[], world: World, o: { env?: Record<string, string>; rows?: number; cols?: number }) {
    this.proc = spawn(
      "python3",
      [ptyHelper, String(o.rows ?? 40), String(o.cols ?? 120), "--", process.execPath, cli, ...args],
      { cwd: world.cwd, env: world.env(o.env), stdio: ["pipe", "pipe", "pipe"] },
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

  /** Type keys: "\x03" is Ctrl-C, "\x1b" is Esc, "\r" is Enter. */
  send(keys: string): void {
    this.proc.stdin!.write(keys);
  }

  /** Type a line and press Enter (the pause lets the input settle first). */
  async submit(line: string): Promise<void> {
    this.send(line);
    await sleep(200);
    this.send("\r");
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

  /** Quit the way a user does: Ctrl-C twice. Returns the exit code. */
  async quit(): Promise<number | null> {
    this.send("\x03");
    await this.waitFor("the quit hint", () => this.frame().includes("again to quit"));
    this.send("\x03");
    return this.exitWithin(15_000);
  }

  /** Kill the pty's whole process group (the helper does that on SIGTERM). */
  async kill(): Promise<void> {
    if (this.code === null) {
      this.proc.kill("SIGTERM");
      await this.exitWithin(5000);
    }
  }
}

/** Pids of processes whose command line contains `tag`. */
export function pidsWith(tag: string): Promise<number[]> {
  return new Promise((resolve, reject) =>
    execFile("ps", ["-A", "-o", "pid=,command="], { timeout: 10_000, maxBuffer: 16 << 20 }, (err, out) => {
      if (err) return reject(err);
      resolve(out.split("\n").filter((l) => l.includes(tag) && !l.includes(" ps ")).map((l) => Number(l.trim().split(/\s+/)[0])));
    }),
  );
}

/** Polls the process list until `ok(count)` of processes with `tag`; returns their pids. */
export async function waitPids(tag: string, ok: (n: number) => boolean, what: string, timeoutMs = 10_000): Promise<number[]> {
  const until = Date.now() + timeoutMs;
  let pids = await pidsWith(tag);
  while (!ok(pids.length) && Date.now() < until) {
    await sleep(200);
    pids = await pidsWith(tag);
  }
  assert.ok(ok(pids.length), `${what}: ${pids.length} processes with ${tag}`);
  return pids;
}

/** Every process with `tag` exits (they get a few seconds to notice); stragglers are killed. */
export async function waitGone(tag: string): Promise<void> {
  try {
    await waitPids(tag, (n) => n === 0, "processes left behind");
  } finally {
    for (const pid of await pidsWith(tag)) process.kill(pid, "SIGKILL");
  }
}

/** A unique tag for marking processes started by one test. */
export const uniqueTag = (name: string) => `${name}-${process.pid}-${Date.now()}`;
