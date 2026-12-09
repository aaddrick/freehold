// CI retry: the script the CI retry workflow runs when a CI run fails, with a
// fake GitHub CLI (harness/fake-gh.mjs) standing in for GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "../scripts/ci-retry.mjs");
const fakeGh = path.join(here, "harness/fake-gh.mjs");

type Job = { name: string; conclusion: string; steps: { name: string; conclusion: string }[] };

const ran = (name: string, conclusion: string): Job => ({
  name,
  conclusion,
  steps: [
    { name: "Set up job", conclusion: "success" },
    { name: "Run npm test", conclusion: conclusion === "success" ? "success" : conclusion },
  ],
});
// What GitHub reports for a job no runner picked up: cancelled, without a step.
const neverStarted = (name: string): Job => ({ name, conclusion: "cancelled", steps: [] });
const green = [ran("acceptance-contract", "success"), ran("test (ubuntu-latest, 22)", "success"), ran("test (ubuntu-latest, 24)", "success"), ran("test (macos-latest, 22)", "success")];

/** Run the retry script on one CI run; returns its exit code and the reruns it asked for. */
function retry(run: { attempt: number; status?: string; conclusion: string; jobs: Job[] }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freehold-ci-retry-"));
  const bin = path.join(dir, ".bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${fakeGh}" "$@"\n`, { mode: 0o755 });
  const data = path.join(dir, "gh.json");
  fs.writeFileSync(data, JSON.stringify({ runViews: { "4242": { status: "completed", ...run } } }));
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_GH: data };
  for (const k of ["GH_TOKEN", "GITHUB_TOKEN"]) delete env[k];
  const r = spawnSync(process.execPath, [script, "4242"], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
  const reruns: { id: string; failed: boolean }[] = JSON.parse(fs.readFileSync(data, "utf8")).reruns ?? [];
  return { code: r.status ?? 1, out: r.stdout + r.stderr, reruns };
}

test("ci-runner-retry: a job no runner picked up is run again", { timeout: 60_000 }, () => {
  for (const attempt of [1, 2]) {
    const r = retry({ attempt, conclusion: "failure", jobs: [...green, neverStarted("test (macos-latest, 24)")] });
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(r.reruns, [{ id: "4242", failed: true }], `attempt ${attempt}: only the jobs that didn't pass are run again\n${r.out}`);
    assert.match(r.out, /test \(macos-latest, 24\)/, "says which job is run again");
  }
});

test("ci-runner-retry: a job that started and failed, timed out or was cancelled isn't run again", { timeout: 60_000 }, () => {
  const cases: [string, Job[]][] = [
    ["a failed test", [...green, ran("test (macos-latest, 24)", "failure")]],
    ["a job cancelled at its timeout", [...green, ran("test (macos-latest, 24)", "cancelled")]],
    ["a failed test beside a job no runner picked up", [...green.slice(1), ran("test (macos-latest, 24)", "failure"), neverStarted("acceptance-contract")]],
  ];
  for (const [what, jobs] of cases) {
    const r = retry({ attempt: 1, conclusion: "failure", jobs });
    assert.equal(r.code, 0, `${what}: ${r.out}`);
    assert.deepEqual(r.reruns, [], `${what} isn't run again\n${r.out}`);
  }
});

test("ci-runner-retry: a run is tried at most three times", { timeout: 60_000 }, () => {
  const r = retry({ attempt: 3, conclusion: "failure", jobs: [...green, neverStarted("test (macos-latest, 24)")] });
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(r.reruns, [], r.out);
  assert.match(r.out, /3/, "says it gave up after three attempts");
});

test("ci-runner-retry: a run that passed or was cancelled as a whole is left alone", { timeout: 60_000 }, () => {
  for (const [conclusion, jobs] of [
    ["success", green],
    ["cancelled", [...green, neverStarted("test (macos-latest, 24)")]],
  ] as const) {
    const r = retry({ attempt: 1, conclusion, jobs: [...jobs] });
    assert.equal(r.code, 0, `${conclusion}: ${r.out}`);
    assert.deepEqual(r.reruns, [], `${conclusion}: ${r.out}`);
  }
});
