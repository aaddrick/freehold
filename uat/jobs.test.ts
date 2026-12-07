// Background jobs: run_in_background, job notes, /jobs, Ctrl-B, and jobs
// ending with their session. The fake model is scripted call by call.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { World, fakeApi, noPty, pidsWith, sleep, waitGone, waitPids, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** A command that sleeps for a unique number of seconds: the number tags its processes. */
const sleeper = () => `sleep ${400_000 + Math.floor(Math.random() * 500_000)}`;

const bash = (req: any, input: Record<string, unknown>): Block => ({ type: "tool_use", id: `t${req.messages.length}`, name: "bash", input: { description: "a command", ...input } });
const say = (text: string): Block[] => [{ type: "text", text }];

/** The text of a message: its text blocks and tool results. */
function textOf(msg: any): string {
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .map((b: any) => (b.type === "text" ? b.text : b.type === "tool_result" ? (typeof b.content === "string" ? b.content : b.content.map((c: any) => c.text ?? "").join("\n")) : ""))
    .join("\n");
}
/** What the model was sent last (the user's message, or the tool results and notes). */
const lastSent = (req: any) => textOf(req.messages.at(-1));

const pgidIn = (text: string) => Number(text.match(/process group (\d+)/)?.[1]);
const logIn = (text: string) => text.match(/(\/\S+\/jobs\/\d+\.log)/)?.[1] ?? "";
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A model scripted call by call: `steps[i]` answers the i-th request; past the end it says "done". */
function scripted(steps: ((req: any) => Block[] | Promise<Block[]>)[]) {
  let n = 0;
  return (req: any) => (steps[n++] ?? (() => say("done")))(req);
}

// ---- headless ------------------------------------------------------------

test("background-jobs: run_in_background returns at once with the job id, log file and process group", { timeout: 60_000 }, async () => {
  const tag = sleeper();
  const w = new World();
  let result = "";
  let groupAlive = false;
  let started = 0;
  let returned = 0;
  const api = await fakeApi(
    scripted([
      (r) => {
        started = Date.now();
        return [bash(r, { command: tag, description: "a long job", run_in_background: true })];
      },
      (r) => {
        returned = Date.now();
        result = lastSent(r);
        try {
          process.kill(-pgidIn(result), 0);
          groupAlive = true;
        } catch {}
        return say("started it");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "start a long job"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(returned - started < 5000, `the call returned at once (${returned - started} ms)`);
    assert.match(result, /\bjob 1\b/);
    assert.match(result, new RegExp(`${escape(w.freeholdHome)}/sessions/[^/\\s]+/jobs/1\\.log`));
    assert.ok(pgidIn(result) > 0, result);
    assert.ok(groupAlive, `process group ${pgidIn(result)} is the running job`);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("background-jobs: the job's stdout and stderr both go to its log file", { timeout: 60_000 }, async () => {
  let result = "";
  const api = await fakeApi(
    scripted([
      (r) => [bash(r, { command: "echo to-stdout; echo to-stderr >&2", run_in_background: true })],
      (r) => {
        result = lastSent(r);
        return [bash(r, { command: "sleep 1" })];
      },
    ]),
  );
  try {
    const r = await new World().run(["-p", "log both"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const log = fs.readFileSync(logIn(result), "utf8");
    assert.match(log, /to-stdout/);
    assert.match(log, /to-stderr/);
  } finally {
    await api.close();
  }
});

test("background-jobs: when a job ends, its note (exit code, run time, last lines) comes with the next tool result", { timeout: 60_000 }, async () => {
  let sent: any = null;
  const api = await fakeApi(
    scripted([
      (r) => [bash(r, { command: "echo line-a; echo line-b; sleep 1; exit 3", description: "the failing job", run_in_background: true })],
      (r) => [bash(r, { command: "sleep 3", description: "wait a bit" })],
      (r) => {
        sent = r.messages.at(-1);
        return say("saw it");
      },
    ]),
  );
  try {
    const r = await new World().run(["-p", "run a job"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(sent.content.some((b: any) => b.type === "tool_result"), "the note rides with a tool result");
    const note = textOf(sent);
    assert.match(note, /Background job 1 \(the failing job: .*\) finished: exit code 3 after \d+s/);
    assert.match(note, /Last lines:\s*line-a\s*line-b/);
  } finally {
    await api.close();
  }
});

test("background-jobs: the model stops a job and everything it started with kill -TERM -PGID", { timeout: 60_000 }, async () => {
  const tag = sleeper();
  let goneAfterKill = false;
  const notes: string[] = [];
  const api = await fakeApi(
    scripted([
      (r) => [bash(r, { command: `${tag} & ${tag} & wait`, description: "two sleepers", run_in_background: true })],
      async (r) => {
        await waitPids(tag, (n) => n >= 3, "the job's shell and both sleepers").catch(() => {}); // asserted below
        return [bash(r, { command: `kill -TERM -${pgidIn(lastSent(r))}`, description: "stop the job" })];
      },
      async (r) => {
        notes.push(lastSent(r));
        goneAfterKill = await waitPids(tag, (n) => n === 0, "the job's processes after kill -TERM -PGID").then(() => true, () => false);
        return [bash(r, { command: "sleep 1" })];
      },
      (r) => {
        notes.push(lastSent(r));
        return say("stopped it");
      },
    ]),
  );
  try {
    const r = await new World().run(["-p", "start then stop"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(goneAfterKill, "the shell and both sleepers are gone after kill -TERM -PGID");
    assert.match(notes.join("\n"), /Background job 1 .* finished: .*SIGTERM/);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("jobs-end-with-session: jobs still running when a headless run ends are killed, and stderr says so", { timeout: 60_000 }, async () => {
  const tag = sleeper();
  const api = await fakeApi(scripted([(r) => [bash(r, { command: tag, description: "a long job", run_in_background: true })]]));
  try {
    const r = await new World().run(["-p", "start and leave"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /killed 1 background job still running: 1 \(a long job\)/);
    await waitPids(tag, (n) => n === 0, "the job after the run ended");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("jobs-end-with-session: a headless model that stops with jobs running is reminded once", { timeout: 60_000 }, async () => {
  const tag = sleeper();
  const api = await fakeApi(scripted([(r) => [bash(r, { command: tag, description: "a long job", run_in_background: true })]]));
  try {
    const r = await new World().run(["-p", "start and leave"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(api.requests.length, 3, "the job, a stop, the reminder, a second stop that ends the run");
    const reminders = api.requests.at(-1).messages.filter((m: any) => /This is a headless run/.test(textOf(m)));
    assert.equal(reminders.length, 1);
    assert.match(textOf(reminders[0]), /background jobs still running then are killed/);
    assert.match(textOf(reminders[0]), new RegExp(`1 \\(a long job; pgid \\d+; log \\S+/jobs/1\\.log\\)`));
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("jobs-end-with-session: a reminded headless model can wait for its jobs before its final reply", { timeout: 60_000 }, async () => {
  let pgid = 0;
  let reminded = false;
  let afterWait = "";
  const api = await fakeApi(
    scripted([
      (r) => [bash(r, { command: "sleep 3; echo finished-job", description: "a slow job", run_in_background: true })],
      (r) => {
        pgid = pgidIn(lastSent(r));
        return say("stopping now");
      },
      (r) => {
        reminded = /This is a headless run/.test(lastSent(r));
        return [bash(r, { command: `while kill -0 -${pgid} 2>/dev/null; do sleep 0.2; done`, description: "wait for the job", timeout_s: 30 })];
      },
      (r) => {
        afterWait = lastSent(r);
        return say("final reply with the job's result");
      },
    ]),
  );
  try {
    const r = await new World().run(["-p", "run it"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(reminded, "the model was reminded of the running job");
    assert.equal(r.stdout.trim(), "final reply with the job's result");
    assert.match(afterWait, /Background job 1 .* finished: exit code 0/);
    assert.match(afterWait, /finished-job/);
    assert.doesNotMatch(r.stderr, /killed \d+ background job/);
  } finally {
    await api.close();
  }
});

// ---- TUI -----------------------------------------------------------------

/** The TUI with a fake model, at the prompt. */
async function tui(w: World, reply: (req: any) => Block[] | Promise<Block[]>, args: string[] = []) {
  const api = await fakeApi(reply);
  const t = w.term(args, { env: { ANTHROPIC_BASE_URL: api.url } });
  await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
  return { api, t };
}

/** Steps that start each command as a background job, then say "started". */
const startJobs = (...commands: { command: string; description: string }[]) => [
  ...commands.map((c) => (r: any) => [bash(r, { ...c, run_in_background: true })]),
  () => say("started"),
];

const footerJobs = /· (\d+) jobs?\b/;

test("background-jobs: a job that ends while the model is idle starts no turn; its note comes with the next message", { skip: noPty, timeout: 90_000 }, async () => {
  let next = "";
  const { api, t } = await tui(
    new World(),
    scripted([
      ...startJobs({ command: "sleep 1; echo job-output-line; exit 4", description: "a short job" }),
      (r) => {
        next = lastSent(r);
        return say("noted");
      },
    ]),
  );
  try {
    await t.submit("start a job");
    await t.waitFor("the model's reply", () => t.text().includes("started"));
    await t.waitFor("the job to end", () => /job 1 exit 4/.test(t.text()));
    await sleep(1500);
    assert.equal(api.requests.length, 2, "no model call when the job ended");
    await t.submit("what happened?");
    await t.waitFor("the next reply", () => t.text().includes("noted"));
    assert.match(next, /what happened\?/);
    assert.match(next, /Background job 1 \(a short job: .*\) finished: exit code 4 after \d+s/);
    assert.match(next, /job-output-line/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("jobs-end-with-session: quitting the TUI kills its running jobs", { skip: noPty, timeout: 90_000 }, async () => {
  const tag = sleeper();
  const { api, t } = await tui(new World(), scripted(startJobs({ command: tag, description: "a long job" })));
  try {
    await t.submit("start a job");
    await t.waitFor("the model's reply", () => t.text().includes("started"));
    await waitPids(tag, (n) => n >= 1, "the job running");
    assert.equal(await t.quit(), 0);
    await waitPids(tag, (n) => n === 0, "the job after quitting");
  } finally {
    await t.kill();
    await api.close();
    await waitGone(tag);
  }
});

test("jobs-end-with-session: /new kills the previous session's running jobs and says so", { skip: noPty, timeout: 90_000 }, async () => {
  const tag = sleeper();
  const { api, t } = await tui(new World(), scripted(startJobs({ command: tag, description: "a long job" })));
  try {
    await t.submit("start a job");
    await t.waitFor("the model's reply", () => t.text().includes("started"));
    await waitPids(tag, (n) => n >= 1, "the job running");
    await t.submit("/new");
    await t.waitFor("the notice", () => /killed 1 background job of the previous session/.test(t.text()));
    await waitPids(tag, (n) => n === 0, "the job after /new");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await waitGone(tag);
  }
});

test("jobs-end-with-session: /resume kills the running jobs of the session being left and says so", { skip: noPty, timeout: 90_000 }, async () => {
  const tag = sleeper();
  const w = new World();
  const earlier = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", "an earlier session"], { env: { ANTHROPIC_BASE_URL: earlier.url } });
    assert.equal(r.code, 0, r.stderr);
  } finally {
    await earlier.close();
  }
  const { api, t } = await tui(w, scripted(startJobs({ command: tag, description: "a long job" })));
  try {
    await t.submit("start a job");
    await t.waitFor("the model's reply", () => t.text().includes("started"));
    await waitPids(tag, (n) => n >= 1, "the job running");
    await t.submit("/resume");
    await t.waitFor("the picker with the earlier session", () => t.frame().includes("an earlier session"));
    t.send("\r");
    await t.waitFor("the notice", () => /killed 1 background job of the previous session/.test(t.text()));
    await waitPids(tag, (n) => n === 0, "the job after /resume");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await waitGone(tag);
  }
});

test("jobs-command: the footer counts running jobs and /jobs lists them with status, process group and log", { skip: noPty, timeout: 90_000 }, async () => {
  const a = sleeper();
  const b = sleeper();
  const { api, t } = await tui(
    new World(),
    scripted(startJobs({ command: a, description: "first sleeper" }, { command: b, description: "second sleeper" }, { command: "exit 5", description: "quick failure" })),
  );
  try {
    await t.submit("start jobs");
    await t.waitFor("the model's reply", () => t.text().includes("started"));
    await t.waitFor("the footer with 2 running jobs", () => t.frame().match(footerJobs)?.[1] === "2");
    const mark = t.raw.length;
    await t.submit("/jobs");
    await t.waitFor("the listing", () => /quick failure/.test(t.text(mark)));
    const list = t.text(mark);
    assert.match(list, /\b1\s+running \S+\s+first sleeper/);
    assert.match(list, /\b2\s+running \S+\s+second sleeper/);
    assert.match(list, /\b3\s+exit 5 after \S+\s+quick failure/);
    for (const n of [1, 2, 3]) assert.match(list, new RegExp(`pgid \\d+ · \\s*\\S+/jobs/${n}\\.log`));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await waitGone(a);
    await waitGone(b);
  }
});

test("jobs-command: /jobs kill ID sends SIGTERM to the process group, then SIGKILL after 3 s", { skip: noPty, timeout: 90_000 }, async () => {
  const polite = sleeper(); // handles SIGTERM and exits
  const stubborn = sleeper(); // ignores SIGTERM
  let started = "";
  const { api, t } = await tui(
    new World(),
    scripted([
      (r) => [bash(r, { command: `trap 'echo got-term; exit 0' TERM; ${polite} & wait`, description: "polite job", run_in_background: true })],
      (r) => {
        started = lastSent(r);
        return [bash(r, { command: `trap '' TERM; ${stubborn}`, description: "stubborn job", run_in_background: true })];
      },
      () => say("started"),
    ]),
  );
  try {
    await t.submit("start jobs");
    await t.waitFor("the model's reply", () => t.text().includes("started"));
    await waitPids(polite, (n) => n >= 2, "the polite job running");
    await waitPids(stubborn, (n) => n >= 1, "the stubborn job running");

    await t.submit("/jobs kill 1");
    await t.waitFor("the kill notice", () => /stopping job 1 \(SIGTERM to process group \d+, SIGKILL after 3s\)/.test(t.text()));
    await waitPids(polite, (n) => n === 0, "the polite job after SIGTERM", 2500);
    await t.waitFor("the TERM trap's output in the log", () => fs.readFileSync(logIn(started), "utf8").includes("got-term"), 5000);

    const sent = Date.now();
    await t.submit("/jobs kill 2");
    await t.waitFor("the kill notice", () => /stopping job 2 /.test(t.text()));
    await sleep(1500);
    assert.ok((await pidsWith(stubborn)).length > 0, "a job that ignores SIGTERM is still there before 3 s");
    await waitPids(stubborn, (n) => n === 0, "the stubborn job after SIGKILL", 10_000);
    assert.ok(Date.now() - sent >= 2500, `SIGKILL came after the grace period (${Date.now() - sent} ms)`);

    await t.waitFor("the footer without jobs", () => !footerJobs.test(t.frame()));
    const mark = t.raw.length;
    await t.submit("/jobs");
    await t.waitFor("the listing", () => /stubborn job/.test(t.text(mark)));
    assert.match(t.text(mark), /\b2\s+killed \(SIGKILL\)/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await waitGone(polite);
    await waitGone(stubborn);
  }
});

test("jobs-command: /jobs kill all stops every running job", { skip: noPty, timeout: 90_000 }, async () => {
  const a = sleeper();
  const b = sleeper();
  const { api, t } = await tui(new World(), scripted(startJobs({ command: a, description: "one" }, { command: b, description: "two" })));
  try {
    await t.submit("start jobs");
    await t.waitFor("the model's reply", () => t.text().includes("started"));
    await t.waitFor("the footer with 2 running jobs", () => t.frame().match(footerJobs)?.[1] === "2");
    await t.submit("/jobs kill all");
    await t.waitFor("the notice", () => /stopping jobs 1, 2/.test(t.text()));
    await waitPids(a, (n) => n === 0, "job 1 after kill all");
    await waitPids(b, (n) => n === 0, "job 2 after kill all");
    await t.waitFor("the footer without jobs", () => !footerJobs.test(t.frame()));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await waitGone(a);
    await waitGone(b);
  }
});

test("ctrl-b-background: Ctrl-B moves the running command to the background; the model gets a job and the output is kept", { skip: noPty, timeout: 90_000 }, async () => {
  const tag = sleeper();
  let result = "";
  const { api, t } = await tui(
    new World(),
    scripted([
      (r) => [bash(r, { command: `echo early-line; ${tag}`, description: "a slow command" })],
      (r) => {
        result = lastSent(r);
        return say("it moved");
      },
    ]),
  );
  try {
    await t.submit("run something slow");
    await t.waitFor("the Ctrl-B hint", () => t.frame().includes("Ctrl-B to background"));
    await waitPids(tag, (n) => n >= 1, "the command running");
    t.send("\x02");
    await t.waitFor("the model's reply", () => t.text().includes("it moved"));
    assert.match(result, /moved this command to the background/);
    assert.match(result, /\bjob 1\b/);
    assert.ok(pgidIn(result) > 0, result);
    assert.match(fs.readFileSync(logIn(result), "utf8"), /early-line/);
    assert.ok((await pidsWith(tag)).length > 0, "the command keeps running");
    await t.waitFor("the footer with 1 running job", () => t.frame().match(footerJobs)?.[1] === "1");
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
    await waitGone(tag);
  }
});

test("ctrl-b-background: with no command running, Ctrl-B moves the cursor left", { skip: noPty, timeout: 90_000 }, async () => {
  const t = new World().term();
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    t.send("ac");
    await t.waitFor("the typed text", () => t.frame().includes("ac"));
    t.send("\x02");
    await sleep(200);
    t.send("b");
    await t.waitFor("the letter inserted before the cursor", () => t.frame().includes("abc"));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
  }
});
