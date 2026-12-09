#!/usr/bin/env node
// Runs a failed CI run's jobs again when GitHub cancelled them because no
// runner ever picked them up. The CI retry workflow (.github/workflows/ci-retry.yml)
// runs it after every CI run; see docs/releasing.md.
//
//   node scripts/ci-retry.mjs RUN_ID
//
// A job no runner picked up is reported as cancelled with no steps. Anything
// else that didn't pass (a failed test, a job that ran into its timeout) is a
// real failure: the run is left red and nothing is run again.
import { execFileSync } from "node:child_process";

const MAX_ATTEMPTS = 3;

const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const say = (msg) => process.stdout.write(msg + "\n");

const id = process.argv[2];
if (!id || !/^\d+$/.test(id)) {
  process.stderr.write("usage: ci-retry.mjs RUN_ID\n");
  process.exit(2);
}

const run = JSON.parse(gh("run", "view", id, "--json", "attempt,status,conclusion,jobs"));
if (run.status !== "completed" || run.conclusion !== "failure") {
  say(`run ${id} is ${run.conclusion || run.status}: nothing to do`);
  process.exit(0);
}

const notPassed = run.jobs.filter((j) => !["success", "skipped", "neutral"].includes(j.conclusion));
const neverStarted = (j) => j.conclusion === "cancelled" && (j.steps ?? []).length === 0;
const real = notPassed.filter((j) => !neverStarted(j));
if (real.length) {
  say(`run ${id} failed in ${real.map((j) => `${j.name} (${j.conclusion})`).join(", ")}: not running it again`);
  process.exit(0);
}
if (notPassed.length === 0) {
  say(`run ${id} failed, but no job did: not running it again`);
  process.exit(0);
}

const names = notPassed.map((j) => j.name).join(", ");
if (run.attempt >= MAX_ATTEMPTS) {
  say(`no runner picked up ${names} in ${run.attempt} attempts: giving up`);
  process.exit(0);
}
gh("run", "rerun", id, "--failed");
say(`no runner picked up ${names}: running it again (attempt ${run.attempt + 1} of ${MAX_ATTEMPTS})`);
