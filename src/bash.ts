import { spawn } from "node:child_process";

export interface BashResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

/**
 * Run one command in a fresh `bash -c`, in its own process group so a timeout
 * or Esc kills the whole tree. Resolves on the shell's exit, not on pipe close,
 * so a job the model detaches with `&`/nohup does not hold the turn open.
 */
export function runBash(
  command: string,
  opts: { cwd: string; timeoutS: number; signal?: AbortSignal; onOutput?: (chunk: string) => void; env?: Record<string, string> },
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
    // Give buffered output a moment to arrive after exit.
    child.on("exit", (code) => setTimeout(() => finish(code), 30));
    child.on("error", (err) => {
      output += String(err);
      finish(127);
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
