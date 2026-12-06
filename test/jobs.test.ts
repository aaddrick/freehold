import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bash, fakeClient, text, tmpHome } from "./helpers.js";
import { fakeApi } from "../uat/harness/fake-api.js";

const home = tmpHome();
const { Agent } = await import("../src/agent.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession } = await import("../src/session.js");
const { JobManager, killAllJobs, formatJobs, jobsBadge, logTail } = await import("../src/jobs.js");
const { systemPrompt } = await import("../src/prompt.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../node_modules/.bin/tsx");
const cli = path.resolve(here, "../src/cli.tsx");

const bg = (id: string, command: string, description = "bg job") => ({
  type: "tool_use" as const,
  id,
  name: "bash",
  input: { command, description, run_in_background: true },
});

function newAgent(steps: Parameters<typeof fakeClient>[0], cfg = {}) {
  const meta = createSession(home, DEFAULT_CONFIG.model);
  const fake = fakeClient(steps);
  const agent = new Agent(meta, { ...DEFAULT_CONFIG, ...cfg }, fake.client);
  const events: any[] = [];
  agent.on((e) => events.push(e));
  return { agent, events, requests: fake.requests };
}

/** Processes in the group, from ps. Zombies are dead but stay visible until reaped. */
const groupPs = (pgid: number) =>
  execFileSync("ps", ["-A", "-o", "pid=,pgid=,stat=,command="], { encoding: "utf8" })
    .split("\n")
    .map((l) => l.trim().split(/\s+/))
    .filter((f) => f[1] === String(pgid));
/**
 * Whether any live (non-zombie) process remains in the group. kill(-pgid, 0)
 * also counts zombies, which on GitHub's macOS runners can linger after the
 * group has been killed.
 */
const alive = (pgid: number) => groupPs(pgid).some((f) => !f[2]!.startsWith("Z"));
async function gone(pgid: number, ms = 10_000): Promise<void> {
  try {
    await until(() => !alive(pgid), ms);
  } catch (e) {
    const rows = groupPs(pgid).map((f) => f.join(" ")).join("\n");
    throw new Error(`process group ${pgid} still has live members after ${ms} ms:\n${rows}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(20);
  }
}
const toolResult = (req: any, id: string) => req.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content : [])).find((b: any) => b.type === "tool_result" && b.tool_use_id === id);
const allText = (req: any) => JSON.stringify(req.messages);

test("run_in_background returns at once with job id, log path and process group", async () => {
  const { agent, requests, events } = newAgent([
    () => ({ content: [bg("b1", "echo started; sleep 30", "long sleep")] }),
    () => ({ content: [text("started it")] }),
  ]);
  const t0 = Date.now();
  const end = await agent.runTurn("start something long");
  assert.equal(end.reason, "done");
  assert.ok(Date.now() - t0 < 5000, "turn did not wait for the job");
  const r = toolResult(requests[1], "b1");
  assert.notEqual(r.is_error, true);
  const job = agent.jobs.running()[0]!;
  assert.equal(job.id, "1");
  assert.equal(job.description, "long sleep");
  assert.equal(job.logPath, path.join(agent.paths.dir, "jobs", "1.log"));
  assert.match(r.content, /background as job 1 \(pid \d+, process group \d+\)/);
  assert.ok(r.content.includes(job.logPath));
  assert.ok(r.content.includes(`kill -TERM -${job.pid}`));
  assert.ok(events.some((e) => e.type === "tool_end" && e.result.jobId === "1"));
  assert.ok(events.some((e) => e.type === "job" && e.state === "started"));
  await until(() => fs.readFileSync(job.logPath, "utf8").includes("started"));
  assert.ok(alive(job.pid));

  const killed = agent.killJobs();
  assert.deepEqual(killed.map((j) => j.id), ["1"]);
  await gone(job.pid);
});

test("a finished job is reported in the next tool result with exit code and tail", async () => {
  const { agent, requests } = newAgent([
    () => ({ content: [bg("b1", "echo line-one; echo line-two; exit 4"), bash("f1", "sleep 0.5")] }),
    () => ({ content: [text("ok")] }),
  ]);
  await agent.runTurn("go");
  const tail = requests[1]!.messages.at(-1).content as any[];
  const note = tail.find((b) => b.type === "text" && b.text.includes("Background job 1"));
  assert.ok(note, "note delivered with the tool results");
  assert.match(note.text, /finished: exit code 4 after \d+s/);
  assert.match(note.text, /line-one\nline-two/);
  // Delivered once.
  assert.equal(allText(requests[1]).split("Background job 1 (").length - 1, 1);
});

test("a job that finishes while idle waits for the next message and starts no turn", async () => {
  const { agent, requests, events } = newAgent([
    () => ({ content: [bg("b1", "sleep 0.2; echo idle-done")] }),
    () => ({ content: [text("started")] }),
    () => ({ content: [text("noted")] }),
  ]);
  await agent.runTurn("start it");
  await until(() => events.some((e) => e.type === "job" && e.state === "finished"));
  await sleep(200);
  assert.equal(requests.length, 2, "no turn started by itself");
  assert.equal(agent.running, false);
  await agent.runTurn("what happened?");
  const user = requests[2]!.messages.at(-1).content as any[];
  assert.match(user.map((b) => b.text).join("\n"), /Background job 1[\s\S]*exit code 0[\s\S]*idle-done[\s\S]*what happened\?/);
});

test("jobs can be killed by the harness or by the model with kill -PGID", async () => {
  let pgid = 0;
  const { agent, requests } = newAgent([
    () => ({ content: [bg("b1", "sleep 30")] }),
    (p) => {
      const r = toolResult(p, "b1");
      pgid = Number(/process group (\d+)/.exec(r.content)![1]);
      return { content: [bash("k1", `kill -TERM -${pgid}; sleep 0.3`)] };
    },
    () => ({ content: [text("stopped it")] }),
  ]);
  await agent.runTurn("start then stop");
  assert.ok(pgid > 0);
  assert.ok(!alive(pgid));
  assert.match(allText(requests[2]), /Background job 1 .*terminated by SIGTERM/);

  // The harness side (/jobs kill).
  const jobs = new JobManager(path.join(home, "jm-kill"));
  const job = jobs.start("sleep 30", { cwd: home, description: "s" });
  assert.equal(jobs.kill(job.id)?.id, job.id);
  await until(() => job.end !== null);
  assert.equal(job.signal, "SIGTERM");
  assert.equal(job.killed, true);
  assert.equal(jobs.kill(job.id), null, "already ended");
  assert.match(formatJobs(jobs.list()), /1 {2}killed \(SIGTERM\) after \d+s {2}s {2}\$ sleep 30/);
});

test("Ctrl-B moves the running command to the background", async () => {
  const { agent, requests, events } = newAgent([
    () => ({ content: [{ ...bash("f1", "echo before; sleep 0.6; echo after; exit 3"), input: { command: "echo before; sleep 0.6; echo after; exit 3", description: "slow", timeout_s: 0.4 } }] }),
    () => ({ content: [text("it is in the background")] }),
    () => ({ content: [text("ok")] }),
  ]);
  assert.equal(agent.background(), null, "nothing to background while idle");
  let moved: any = null;
  agent.on((e) => {
    if (e.type === "tool_output" && !moved) moved = agent.background();
  });
  const t0 = Date.now();
  await agent.runTurn("run slow");
  assert.ok(moved, "background() returned the job");
  assert.ok(Date.now() - t0 < 600, "tool call returned before the command finished");
  assert.equal(agent.foregroundRunning, false);
  const r = toolResult(requests[1], "f1");
  assert.match(r.content, /^The user moved this command to the background after \d+s\. Running in the background as job 1/);
  assert.ok(r.content.includes(moved.logPath));
  assert.equal(moved.origin, "moved");
  assert.ok(events.some((e) => e.type === "tool_end" && e.result.backgrounded && e.result.jobId === "1"));

  // Neither the 0.4 s timeout nor Esc kills it any more; output keeps going to the log.
  agent.stop();
  await until(() => moved.end !== null);
  assert.equal(moved.exitCode, 3);
  assert.equal(fs.readFileSync(moved.logPath, "utf8"), "before\nafter\n");
  await agent.runTurn("and?");
  assert.match(allText(requests[2]), /Background job 1 \(slow: .*\) finished: exit code 3[\s\S]*before\\nafter/);
});

test("killAllJobs (freehold exiting) kills every session's jobs", async () => {
  const a = new JobManager(path.join(home, "jm-a"));
  const b = new JobManager(path.join(home, "jm-b"));
  const j1 = a.start("sleep 30", { cwd: home });
  const j2 = b.start("sleep 30 & sleep 30; wait", { cwd: home });
  await sleep(100);
  const killed = killAllJobs();
  assert.deepEqual(new Set(killed.map((j) => j.pid)), new Set([j1.pid, j2.pid]));
  await until(() => !alive(j1.pid) && !alive(j2.pid));
  // Ids continue after an earlier run's logs.
  assert.equal(new JobManager(path.join(home, "jm-a")).start("true", { cwd: home }).id, "2");
});

test("headless: jobs still running at the end are killed and reported on stderr", { timeout: 60_000 }, async () => {
  let pgid = 0;
  const api = await fakeApi((req) => {
    const r = toolResult(req, "b1");
    if (!r) return [bg("b1", "sleep 30", "server")];
    pgid = Number(/process group (\d+)/.exec(typeof r.content === "string" ? r.content : r.content[0].text)![1]);
    return [{ type: "text", text: "left it running" }];
  });
  try {
    const env = { ANTHROPIC_BASE_URL: api.url, ANTHROPIC_API_KEY: "test", FREEHOLD_HOME: home, HOME: home };
    for (const k of ["FREEHOLD_PARENT_SESSION", "FREEHOLD_DEPTH", "FREEHOLD_BUDGET_USD"]) delete process.env[k];
    const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(tsx, [cli, "-p", "start a server", "--no-mcp"], { cwd: home, env: { ...process.env, ...env }, timeout: 45_000 }, (err, stdout, stderr) =>
        resolve({ code: err ? ((err as any).code ?? 1) : 0, stdout, stderr }),
      ),
    );
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "left it running");
    assert.match(r.stderr, /killed 1 background job still running: 1 \(server\)/);
    assert.ok(pgid > 0);
    await until(() => !alive(pgid));
  } finally {
    await api.close();
  }
});

test("job helpers and prompt text", () => {
  assert.equal(jobsBadge(0), "");
  assert.equal(jobsBadge(1), "1 job");
  assert.equal(jobsBadge(3), "3 jobs");
  assert.match(formatJobs([]), /no background jobs/);
  const f = path.join(home, "tail.log");
  fs.writeFileSync(f, Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n") + "\n");
  assert.equal(logTail(f, 3), "l27\nl28\nl29");
  assert.equal(logTail(path.join(home, "missing.log")), "");
  const p = systemPrompt("/t.json");
  assert.match(p, /run_in_background: true/);
  assert.match(p, /kill -TERM -PGID/);
  assert.doesNotMatch(p, /nohup/);
});

test("jobs die with the freehold process however it exits (process.exit, SIGTERM)", { timeout: 30_000 }, async () => {
  const jobsModule = path.resolve(here, "../src/jobs.ts");
  for (const how of ["process.exit(130)", "process.kill(process.pid, 'SIGTERM')"]) {
    const script = path.join(home, `exit-${how.length}.ts`);
    fs.writeFileSync(
      script,
      `import { JobManager } from ${JSON.stringify(jobsModule)};
const j = new JobManager(${JSON.stringify(path.join(home, "jm-exit"))}).start("sleep 30", { cwd: ${JSON.stringify(home)} });
console.log(j.pid);
setTimeout(() => ${how}, 100);
setInterval(() => {}, 1000);`,
    );
    const out = await new Promise<string>((resolve) => execFile(tsx, [script], { timeout: 20_000 }, (_e, stdout) => resolve(stdout)));
    const pid = Number(out.trim());
    assert.ok(pid > 0, `${how}: got pid`);
    await until(() => !alive(pid));
  }
});

test("headless: stopping with jobs running gets one reminder; interactive gets none", async () => {
  const steps = () => [
    () => ({ content: [bg("t1", "sleep 30")] }),
    () => ({ content: [text("started")] }),
    () => ({ content: [text("not waiting")] }),
    () => ({ content: [text("should not be reached")] }),
  ];
  const h = newAgent(steps());
  h.agent.headless = true;
  const end = await h.agent.runTurn("go");
  assert.equal(end.reason, "done");
  assert.equal(h.requests.length, 3, "one extra model call for the reminder, not a loop");
  const last = JSON.stringify(h.requests[2]!.messages.at(-1));
  assert.match(last, /headless run/);
  assert.match(last, /pgid \d+/);
  h.agent.killJobs();

  const i = newAgent(steps());
  await i.agent.runTurn("go");
  assert.equal(i.requests.length, 2, "interactive sessions keep jobs running after the turn");
  i.agent.killJobs();
});

test("kill escalates to SIGKILL when a group member outlives the shell", async () => {
  const dir = fs.mkdtempSync(path.join(home, "jobs-"));
  const jm = new JobManager(dir, () => {});
  // The shell exits on SIGTERM; its child ignores SIGTERM and keeps the group alive.
  const job = jm.start(`bash -c 'trap "" TERM; echo ready; sleep 30' & wait`, { cwd: dir, description: "stubborn" });
  await until(() => fs.readFileSync(job.logPath, "utf8").includes("ready"));
  jm.kill(job.id, 300);
  await gone(job.pid, 5000);
  jm.killAll();
});
