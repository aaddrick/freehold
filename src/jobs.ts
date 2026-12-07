import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

/** How long to wait for a moved job's pipes after it exits when a detached grandchild still holds them. */
const DETACHED_GRACE_MS = 250;

/** A command running (or that ran) in the background. */
export interface Job {
  /** Short id, unique within the session ("1", "2", ...). */
  id: string;
  command: string;
  description: string;
  /** The shell's pid, which is also its process group id. */
  pid: number;
  start: number;
  end: number | null;
  /** stdout and stderr, interleaved. */
  logPath: string;
  exitCode: number | null;
  signal: string | null;
  /** How it got here: started with run_in_background, or moved there with Ctrl-B. */
  origin: "background" | "moved";
  /** Stopped by the harness (kill or shutdown) rather than exiting on its own. */
  killed: boolean;
}

export type JobListener = (job: Job, state: "started" | "finished") => void;

const live = new Set<JobManager>();
let hooked = false;

/** Kill every running job in this process (freehold is exiting). */
export function killAllJobs(): Job[] {
  return [...live].flatMap((m) => m.killAll());
}

function hookProcessExit(): void {
  if (hooked) return;
  hooked = true;
  // Last resort: whatever way freehold leaves, its jobs go with it.
  process.on("exit", () => void killAllJobs());
  for (const sig of ["SIGHUP", "SIGTERM"] as const) {
    process.once(sig, () => {
      killAllJobs();
      process.exit(sig === "SIGHUP" ? 129 : 143);
    });
  }
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // already gone
  }
}

/** Background jobs of one session. Logs live in `<session>/jobs/<id>.log`. */
export class JobManager {
  private jobs: Job[] = [];
  private next: number;
  private disposed = false;

  constructor(
    readonly dir: string,
    private listener: JobListener = () => {},
  ) {
    // Ids continue after logs left by earlier runs of a resumed session.
    let max = 0;
    try {
      for (const f of fs.readdirSync(dir)) max = Math.max(max, Number(/^(\d+)\.log$/.exec(f)?.[1] ?? 0));
    } catch {
      // no jobs yet
    }
    this.next = max + 1;
  }

  list(): readonly Job[] {
    return this.jobs;
  }

  running(): Job[] {
    return this.jobs.filter((j) => j.end === null);
  }

  get(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  private newJob(command: string, description: string, origin: Job["origin"], pid: number, start: number): Job {
    fs.mkdirSync(this.dir, { recursive: true });
    const id = String(this.next++);
    return { id, command, description, pid, start, end: null, logPath: path.join(this.dir, `${id}.log`), exitCode: null, signal: null, origin, killed: false };
  }

  /**
   * Track `child` as `job`. A job writing straight to its log is finished as
   * soon as it exits: its output is already in the log, and the model hears of
   * it before anything can see its process group gone. A job whose output
   * comes through `pipes` (one moved from the foreground) is finished once
   * those close, or a moment after exit if a detached grandchild holds them.
   */
  private register(job: Job, child: ChildProcess, pipes: Array<Readable | null> = [], onExit: () => void = () => {}): void {
    this.jobs.push(job);
    this.disposed = false;
    live.add(this);
    hookProcessExit();
    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      onExit();
      if (job.end !== null) return;
      job.end = Date.now();
      job.exitCode = code;
      job.signal = signal;
      if (!this.disposed) this.listener(job, "finished");
    };
    child.on("exit", (code, signal) => {
      const open = pipes.filter((p): p is Readable => !!p && !p.readableEnded && !p.destroyed);
      if (open.length === 0) return finish(code, signal);
      let left = open.length;
      const timer = setTimeout(() => finish(code, signal), DETACHED_GRACE_MS);
      for (const p of open) {
        p.once("end", () => {
          if (--left > 0) return;
          clearTimeout(timer);
          finish(code, signal);
        });
      }
    });
    this.listener(job, "started");
  }

  /** Start `command` detached, with its output going to the job's log. */
  start(command: string, opts: { cwd: string; description?: string; env?: Record<string, string> }): Job {
    const job = this.newJob(command, opts.description ?? "", "background", 0, Date.now());
    const fd = fs.openSync(job.logPath, "a");
    let child: ChildProcess;
    try {
      child = spawn("bash", ["-c", command], {
        cwd: opts.cwd,
        detached: true,
        stdio: ["ignore", fd, fd],
        env: { ...process.env, FREEHOLD: "1", PAGER: "cat", GIT_PAGER: "cat", ...opts.env },
      });
    } finally {
      fs.closeSync(fd);
    }
    child.on("error", () => {});
    if (!child.pid) {
      this.next--;
      throw new Error(`could not start the job (cwd ${opts.cwd})`);
    }
    child.unref();
    job.pid = child.pid;
    this.register(job, child);
    return job;
  }

  /**
   * Take over a command that was running in the foreground (Ctrl-B): what it
   * printed so far goes to the log, and so does everything after.
   */
  adopt(child: ChildProcess, output: string, opts: { command: string; description?: string; start: number }): Job {
    const job = this.newJob(opts.command, opts.description ?? "", "moved", child.pid ?? 0, opts.start);
    fs.writeFileSync(job.logPath, output);
    const onData = (b: Buffer) => {
      try {
        fs.appendFileSync(job.logPath, b);
      } catch {
        // log is best effort
      }
    };
    for (const s of [child.stdout, child.stderr]) {
      s?.on("data", onData);
      (s as unknown as { unref?: () => void } | null)?.unref?.();
    }
    child.unref();
    this.register(job, child, [child.stdout, child.stderr], () => {
      // Stop reading pipes a grandchild may still hold.
      child.stdout?.destroy();
      child.stderr?.destroy();
    });
    return job;
  }

  /**
   * SIGTERM the job's process group, then SIGKILL it if anything in the group
   * is still there after `graceMs`. That checks the group, not the shell: the
   * shell may die at once while a child that handles SIGTERM lives on.
   */
  kill(id: string, graceMs = 3000): Job | null {
    const job = this.get(id);
    if (!job || job.end !== null) return null;
    job.killed = true;
    killGroup(job.pid, "SIGTERM");
    setTimeout(() => {
      if (groupAlive(job.pid)) killGroup(job.pid, "SIGKILL");
    }, graceMs).unref();
    return job;
  }

  /** SIGKILL every running job (session ending). Returns the jobs that were running. */
  killAll(): Job[] {
    const running = this.running();
    this.disposed = true;
    live.delete(this);
    for (const job of running) {
      job.killed = true;
      killGroup(job.pid, "SIGKILL");
    }
    return running;
  }
}

/** The last `n` lines of a job's log (reads at most the final 16 KB). */
export function logTail(file: string, n = 10, maxChars = 2000): string {
  let text = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 16_384);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
  const lines = text.replace(/\s+$/, "").split("\n").slice(-n).join("\n");
  return lines.length > maxChars ? `...${lines.slice(lines.length - maxChars)}` : lines;
}

/** "exit 0", "killed (SIGTERM)", "running". */
export function jobStatus(job: Job): string {
  if (job.end === null) return "running";
  if (job.signal) return `${job.killed ? "killed" : "terminated"} (${job.signal})`;
  return `exit ${job.exitCode}`;
}

function since(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

/** The /jobs listing: one entry per job, newest last. */
export function formatJobs(jobs: readonly Job[], now = Date.now()): string {
  if (jobs.length === 0) return "no background jobs (the model starts them with run_in_background; Ctrl-B moves a running command there)";
  const lines = jobs.map((j) => {
    const took = since((j.end ?? now) - j.start);
    const state = j.end === null ? `running ${took}` : `${jobStatus(j)} after ${took}`;
    const cmd = j.command.replace(/\s+/g, " ");
    return `${j.id.padStart(3)}  ${state}  ${j.description || cmd}${j.description ? `  $ ${cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd}` : ""}\n     pgid ${j.pid} · ${j.logPath}`;
  });
  const running = jobs.some((j) => j.end === null);
  return `${lines.join("\n")}${running ? "\n/jobs kill ID (or all) stops a job" : ""}`;
}

/** Footer text: "1 job", "3 jobs", or "" when none are running. */
export function jobsBadge(running: number): string {
  return running === 0 ? "" : `${running} job${running === 1 ? "" : "s"}`;
}
