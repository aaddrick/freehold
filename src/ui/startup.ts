import os from "node:os";
import type { McpServerStatus } from "../mcp.js";

/** ~/… for paths under the home folder. */
export function tildify(p: string): string {
  const home = os.homedir();
  return p === home || p.startsWith(home + "/") ? `~${p.slice(home.length)}` : p;
}

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const dim = (s: string) => `\x1b[2m${s}\x1b[22m`;
const green = (s: string) => `\x1b[32m${s}\x1b[39m`;
const red = (s: string) => `\x1b[31m${s}\x1b[39m`;
const yellow = (s: string) => `\x1b[33m${s}\x1b[39m`;

function secs(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

/** Visible width, ignoring SGR escapes. */
function visible(s: string): number {
  return [...s.replace(/\x1b\[[0-9;]*m/g, "")].length;
}

/** Cut to `width` visible columns so a line never wraps (wrapping breaks cursor-up redraws). */
function fit(s: string, width: number): string {
  if (visible(s) <= width) return s;
  let out = "";
  let n = 0;
  for (const part of s.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) {
      out += part;
      continue;
    }
    for (const ch of part) {
      if (n >= width - 1) return `${out}…\x1b[0m`;
      out += ch;
      n++;
    }
  }
  return out;
}

/**
 * One server's line. `now` drives the live timer for in-progress servers;
 * `color` is off for logs and non-terminals.
 */
export function statusLine(
  s: McpServerStatus,
  o: { nameWidth: number; frame: number; now: number; timeoutMs: number; color: boolean },
): string {
  const c = o.color ? { dim, green, red, yellow } : { dim: (x: string) => x, green: (x: string) => x, red: (x: string) => x, yellow: (x: string) => x };
  const name = s.name.padEnd(o.nameWidth);
  const elapsed = s.startedAt !== undefined && (s.state === "connecting" || s.state === "listing") ? o.now - s.startedAt : s.ms;
  switch (s.state) {
    case "connecting":
    case "listing": {
      const what = s.state === "connecting" ? "starting…" : "listing tools…";
      const slow = s.excluded
        ? c.yellow(" skipped: not used this session")
        : elapsed > 5000 && o.timeoutMs > 0
          ? c.yellow(` still waiting, gives up at ${secs(o.timeoutMs)}`)
          : "";
      return `  ${c.yellow(SPIN[o.frame % SPIN.length]!)} ${name}  ${what} ${c.dim(secs(elapsed))}${slow}`;
    }
    case "connected": {
      const n = s.tools.length;
      const w = s.warnings?.length ?? 0;
      const warn = w ? c.yellow(` ⚠ ${w} warning${w === 1 ? "" : "s"}`) : "";
      const late = s.excluded ? c.yellow(" connected after the tool list was fixed; not used this session") : "";
      return `  ${s.excluded ? c.yellow("○") : c.green("✓")} ${name}  ${n} tool${n === 1 ? "" : "s"} ${c.dim(secs(s.ms))}${warn}${late}`;
    }
    case "failed":
      return `  ${c.red("✗")} ${name}  ${c.red(s.error ?? "failed")} ${c.dim(secs(s.ms))}${s.log ? c.dim(`  log: ${tildify(s.log)}`) : ""}`;
    case "disabled":
      return `  ${c.dim("○")} ${name}  ${c.dim("disabled")}`;
  }
}

/**
 * Live startup status for MCP servers on stderr. On a terminal it redraws a
 * block of one line per server with spinners and timers; elsewhere it prints
 * a line as each server finishes.
 */
export class StartupProgress {
  private rows = new Map<string, McpServerStatus>();
  private order: string[];
  private nameWidth: number;
  private drawn = 0;
  private frame = 0;
  private timer: NodeJS.Timeout | null = null;
  private readonly tty: boolean;
  private readonly began = Date.now();

  constructor(
    names: string[],
    private timeoutMs: number,
    private out: NodeJS.WriteStream = process.stderr,
    /** Only report failures (sub-agent runs). */
    private quiet = false,
  ) {
    this.order = [...names].sort((a, b) => a.localeCompare(b));
    this.nameWidth = Math.min(24, Math.max(...this.order.map((n) => n.length)));
    this.tty = !quiet && !!out.isTTY && process.env.TERM !== "dumb";
    for (const n of this.order) this.rows.set(n, { name: n, state: "connecting", tools: [], ms: 0, startedAt: Date.now() });
    if (this.tty) {
      this.out.write("\x1b[?25l"); // hide cursor while animating
      this.draw();
      this.timer = setInterval(() => {
        this.frame++;
        this.draw();
      }, 80);
    } else if (!quiet) {
      this.out.write(`connecting to MCP servers: ${this.order.join(", ")}\n`);
    }
  }

  update(s: McpServerStatus): void {
    const prev = this.rows.get(s.name);
    this.rows.set(s.name, { ...s, startedAt: prev?.startedAt });
    if (this.tty) return this.draw();
    if (s.state === "failed" || (s.state === "connected" && !this.quiet)) {
      this.out.write(`${statusLine(s, { nameWidth: this.nameWidth, frame: 0, now: Date.now(), timeoutMs: this.timeoutMs, color: false })}\n`);
      if (!this.quiet) for (const w of s.warnings ?? []) this.out.write(`    ⚠ ${w}\n`);
    }
  }

  private header(): string {
    const all = [...this.rows.values()];
    const done = all.filter((r) => r.state !== "connecting" && r.state !== "listing").length;
    const waiting = done < all.length;
    const title = waiting ? `Starting MCP servers (${done}/${all.length})` : `MCP servers ready`;
    return `${this.tty ? "\x1b[1m" : ""}${title}${this.tty ? "\x1b[22m" : ""}${waiting ? dim(`  ${secs(Date.now() - this.began)} · Ctrl-C to quit`) : ""}`;
  }

  private draw(): void {
    const width = Math.max(20, (this.out.columns || 80) - 1);
    const now = Date.now();
    const lines = [
      this.header(),
      ...this.order.map((n) => statusLine(this.rows.get(n)!, { nameWidth: this.nameWidth, frame: this.frame, now, timeoutMs: this.timeoutMs, color: true })),
    ].map((l) => fit(l, width));
    let buf = this.drawn ? `\x1b[${this.drawn}A` : "";
    for (const l of lines) buf += `\r\x1b[2K${l}\n`;
    this.out.write(buf);
    this.drawn = lines.length;
  }

  /** Final redraw (leaves the block in scrollback) and restore the cursor. */
  finish(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.tty) {
      this.draw();
      this.out.write("\x1b[?25h");
    }
  }
}

/** One-line summary for the TUI scrollback after startup. Null if there are no servers. */
export function mcpSummary(status: McpServerStatus[]): { text: string; level: "info" | "warn" } | null {
  if (status.length === 0) return null;
  const ok = status.filter((s) => s.state === "connected" && !s.excluded);
  const late = status.filter((s) => s.state === "connected" && s.excluded);
  const failed = status.filter((s) => s.state === "failed");
  const tools = ok.reduce((n, s) => n + s.tools.length, 0);
  const parts = [`MCP: ${ok.length}/${status.length - status.filter((s) => s.state === "disabled").length} servers connected, ${tools} tool${tools === 1 ? "" : "s"}`];
  for (const f of failed) parts.push(`✗ ${f.name}: ${f.error}${f.log ? ` (log: ${tildify(f.log)})` : ""}`);
  const warned = ok.flatMap((s) => (s.warnings ?? []).map((w) => `⚠ ${s.name}: ${w}`));
  parts.push(...warned);
  for (const l of late) parts.push(`○ ${l.name}: connected after the tool list was fixed; not used this session`);
  const notable = failed.length || warned.length || late.length;
  if (notable) parts.push("/mcp for details");
  return { text: parts.join("\n"), level: notable ? "warn" : "info" };
}

/**
 * Compact progress for servers still starting, e.g.
 * "MCP 2/4 · ⚠ 1 warning · slow starting… 3.1s, docs listing tools… 1.2s".
 * Null when none are.
 */
export function mcpProgress(status: McpServerStatus[], now: number): string | null {
  const starting = status.filter((s) => s.state === "connecting" || s.state === "listing");
  if (starting.length === 0) return null;
  const total = status.filter((s) => s.state !== "disabled").length;
  const failed = status.filter((s) => s.state === "failed").length;
  const warnings = status.reduce((n, s) => n + (s.state === "connected" ? (s.warnings?.length ?? 0) : 0), 0);
  const each = starting.map((s) => {
    const what = s.state === "connecting" ? "starting…" : "listing tools…";
    return `${s.name} ${what} ${secs(now - (s.startedAt ?? now))}${s.excluded ? " (skipped)" : ""}`;
  });
  const notes = [failed ? `✗ ${failed} failed` : "", warnings ? `⚠ ${warnings} warning${warnings === 1 ? "" : "s"}` : ""].filter(Boolean);
  return [`MCP ${total - starting.length}/${total}`, ...notes, each.join(", ")].join(" · ");
}
