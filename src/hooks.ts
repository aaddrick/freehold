import { spawn } from "node:child_process";
import type { HookEvent, HookSpec, HooksConfig } from "./config.js";

/**
 * Shell hooks, modeled on Claude Code's: each hook is a command that gets a
 * JSON description of the event on stdin.
 *
 *   exit 0  success. For SessionStart and UserPromptSubmit, stdout is added
 *           to the model's context; elsewhere only JSON `additionalContext` is.
 *   exit 2  block. stderr (or stdout) is the reason:
 *             PreToolUse        the call is not run; the reason is its result
 *             PostToolUse       the reason is appended to the result
 *             UserPromptSubmit  the prompt is not sent; the reason is shown
 *             Stop              the model keeps going with the reason as input
 *   other   a non-blocking error, shown to the user.
 *
 * Stdout that is a JSON object with `"decision": "block"` blocks the same way
 * as exit 2, with `reason` as the message.
 */

export interface HookPayload {
  hook_event_name: HookEvent;
  session_id: string;
  transcript_path: string;
  cwd: string;
  [k: string]: unknown;
}

export interface HookOutcome {
  /** True when some hook blocked (exit 2 or decision: block). */
  blocked: boolean;
  /** Why it was blocked, for the model or the user. */
  reason: string;
  /** Stdout from successful hooks (context for SessionStart/UserPromptSubmit). */
  context: string;
  /** Problems to show the user: non-zero exits, timeouts. */
  warnings: string[];
}

interface Resolved {
  matcher?: string;
  command: string;
  timeoutS: number;
}

function resolve(specs: HookSpec[] | undefined): Resolved[] {
  const out: Resolved[] = [];
  for (const s of specs ?? []) {
    if (s.command) out.push({ matcher: s.matcher, command: s.command, timeoutS: s.timeout_s ?? 60 });
    for (const h of s.hooks ?? []) {
      if (h.command) out.push({ matcher: s.matcher, command: h.command, timeoutS: h.timeout_s ?? h.timeout ?? s.timeout_s ?? 60 });
    }
  }
  return out;
}

function matches(matcher: string | undefined, tool: string | undefined): boolean {
  if (!matcher || matcher === "*" || tool === undefined) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(tool);
  } catch {
    return matcher === tool;
  }
}

export class Hooks {
  constructor(private config: HooksConfig = {}) {}

  has(event: HookEvent): boolean {
    return resolve(this.config[event]).length > 0;
  }

  get any(): boolean {
    return Object.values(this.config).some((v) => resolve(v).length > 0);
  }

  /** Run every hook for `event` (in order) that matches `tool`. */
  async run(event: HookEvent, payload: HookPayload, opts: { tool?: string; signal?: AbortSignal } = {}): Promise<HookOutcome> {
    const outcome: HookOutcome = { blocked: false, reason: "", context: "", warnings: [] };
    const hooks = resolve(this.config[event]).filter((h) => matches(h.matcher, opts.tool));
    const reasons: string[] = [];
    const context: string[] = [];
    for (const h of hooks) {
      const r = await runHook(h.command, JSON.stringify(payload), { cwd: payload.cwd, timeoutS: h.timeoutS, signal: opts.signal, sessionId: payload.session_id });
      const label = `${event} hook \`${h.command}\``;
      if (r.timedOut) {
        outcome.warnings.push(`${label} timed out after ${h.timeoutS}s`);
        continue;
      }
      if (r.aborted) continue;
      const json = parseJson(r.stdout);
      if (r.code === 2 || json?.decision === "block") {
        outcome.blocked = true;
        reasons.push((json?.reason as string | undefined)?.trim() || r.stderr.trim() || r.stdout.trim() || `blocked by ${label}`);
        continue;
      }
      if (r.code !== 0) {
        outcome.warnings.push(`${label} failed (exit ${r.code})${r.stderr.trim() ? `: ${r.stderr.trim().slice(0, 500)}` : ""}`);
        continue;
      }
      // Plain stdout is context only where it's expected; elsewhere it's just a hook printing.
      const plainOk = event === "SessionStart" || event === "UserPromptSubmit";
      const extra = json ? (json.additionalContext ?? (json.hookSpecificOutput as any)?.additionalContext) : plainOk ? r.stdout : "";
      if (typeof extra === "string" && extra.trim()) context.push(extra.trim());
    }
    outcome.reason = reasons.join("\n");
    outcome.context = context.join("\n");
    return outcome;
  }
}

function parseJson(s: string): Record<string, unknown> | null {
  const t = s.trim();
  if (!t.startsWith("{")) return null;
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

interface HookRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

function runHook(command: string, input: string, opts: { cwd: string; timeoutS: number; signal?: AbortSignal; sessionId: string }): Promise<HookRun> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], {
      cwd: opts.cwd,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, FREEHOLD: "1", FREEHOLD_SESSION_ID: opts.sessionId, FREEHOLD_PROJECT_DIR: opts.cwd },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let done = false;
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf8")));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf8")));
    child.stdin.on("error", () => {}); // hook may exit without reading stdin
    child.stdin.end(input);
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // gone
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutS * 1000);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr, timedOut, aborted });
    };
    child.on("close", (code) => finish(code));
    child.on("error", (err) => {
      stderr += String(err);
      finish(127);
    });
  });
}
