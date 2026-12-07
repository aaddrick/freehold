import { spawn, type ChildProcess } from "node:child_process";

export interface BashResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  /** Moved to the background while running (Ctrl-B); the process lives on. */
  backgrounded?: boolean;
  /** The background job it became, when backgrounded or started with run_in_background. */
  jobId?: string;
}

/** A running foreground command handed over to someone else (see `onStart`). */
export interface DetachedRun {
  child: ChildProcess;
  /** Output printed so far. */
  output: string;
  start: number;
}

/**
 * Run one command in a fresh `bash -c`, in its own process group so a timeout
 * or Esc kills the whole tree. Resolves on the shell's exit, not on pipe close,
 * so a job the model detaches with `&`/nohup does not hold the turn open.
 */
/** How long to wait for pipes after exit when a detached job still holds them. */
const DETACHED_GRACE_MS = 250;

export function runBash(
  command: string,
  opts: {
    cwd: string;
    timeoutS: number;
    signal?: AbortSignal;
    onOutput?: (chunk: string) => void;
    env?: Record<string, string>;
    /**
     * Receives `detach`: calling it while the command runs resolves this call
     * at once (`backgrounded: true`) and hands over the live process, without
     * the timeout or abort signal attached. Returns null once it has finished.
     */
    onStart?: (detach: () => DetachedRun | null) => void;
  },
): Promise<BashResult> {
  const start = Date.now();
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], {
      cwd: opts.cwd,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, FREEHOLD: "1", PAGER: "cat", GIT_PAGER: "cat", ...opts.env },
    });
    let output = "";
    let timedOut = false;
    let aborted = false;
    let done = false;
    const onData = (b: Buffer) => {
      const s = b.toString("utf8");
      output += s;
      opts.onOutput?.(s);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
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
      // Stop reading pipes a detached job may still hold.
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      resolve({ exitCode: code, output, timedOut, aborted, durationMs: Date.now() - start });
    };
    // Finish once the command has exited and both pipes have closed, so no
    // output still in flight is lost on a busy machine. A job the command
    // detached (`&`, nohup) can hold the pipes open; don't wait for it longer
    // than a moment.
    let exitCode: number | null | undefined;
    let openPipes = 2;
    const pipeClosed = () => {
      if (--openPipes === 0 && exitCode !== undefined) finish(exitCode);
    };
    child.stdout.on("end", pipeClosed);
    child.stderr.on("end", pipeClosed);
    child.on("exit", (code) => {
      exitCode = code;
      if (openPipes === 0) finish(code);
      else setTimeout(() => finish(code), DETACHED_GRACE_MS);
    });
    child.on("error", (err) => {
      output += String(err);
      finish(127);
    });
    opts.onStart?.(() => {
      if (done || !child.pid) return null;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      child.stdout.off("data", onData);
      child.stderr.off("data", onData);
      const durationMs = Date.now() - start;
      resolve({ exitCode: null, output, timedOut: false, aborted: false, durationMs, backgrounded: true });
      return { child, output, start };
    });
  });
}

/** Keep the head and tail of long output, marking what was cut. */
export function truncateOutput(s: string, max: number): string {
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.4);
  const tail = max - head;
  const cut = s.length - head - tail;
  return `${s.slice(0, head)}\n... [${cut} chars truncated] ...\n${s.slice(s.length - tail)}`;
}
