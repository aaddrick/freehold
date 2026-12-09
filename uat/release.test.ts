// Releases: the release script run against a throwaway git repo, with a fake
// GitHub CLI (harness/fake-gh.mjs) standing in for GitHub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "../scripts/release.mjs");
const fakeGh = path.join(here, "harness/fake-gh.mjs");

type Issue = { title: string; labels?: string[]; comments?: string[] };

/** A git repo with a fake gh on PATH. */
class Repo {
  readonly dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "freehold-release-")));
  readonly bin = path.join(this.dir, ".bin");
  readonly ghData = path.join(this.dir, ".gh.json");
  readonly data: { runs: Record<string, unknown[]>; issues: Record<string, Issue> } = { runs: {}, issues: {} };

  constructor() {
    fs.mkdirSync(this.bin);
    fs.writeFileSync(path.join(this.bin, "gh"), `#!/bin/sh\nexec "${process.execPath}" "${fakeGh}" "$@"\n`, { mode: 0o755 });
    this.git("init", "-q", "-b", "main");
    this.git("config", "user.name", "Test");
    this.git("config", "user.email", "test@example.com");
    this.git("config", "commit.gpgsign", "false");
    this.git("config", "tag.gpgsign", "false");
    fs.writeFileSync(path.join(this.dir, ".gitignore"), ".bin/\n.gh.json\n");
  }

  git(...args: string[]): string {
    return execFileSync("git", args, { cwd: this.dir, encoding: "utf8" }).trim();
  }

  /** Commit a change with this message; returns the commit's sha. */
  commit(message: string): string {
    fs.appendFileSync(path.join(this.dir, "log.txt"), message + "\n");
    this.git("add", "-A");
    this.git("commit", "-q", "-m", message);
    return this.head();
  }

  head(): string {
    return this.git("rev-parse", "HEAD");
  }

  tag(name: string): void {
    this.git("tag", name);
  }

  /** Mark CI on this commit (default: HEAD) as passed, failed or still running. */
  ci(state: "success" | "failure" | "in_progress", sha = this.head()): void {
    this.data.runs[sha] = [state === "in_progress" ? { status: "in_progress", conclusion: "" } : { status: "completed", conclusion: state }];
  }

  issue(n: number, title: string, labels: string[] = []): void {
    this.data.issues[n] = { title, labels };
  }

  run(args: string[], extraEnv: Record<string, string> = {}): { code: number; stdout: string; stderr: string } {
    fs.writeFileSync(this.ghData, JSON.stringify(this.data));
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${this.bin}${path.delimiter}${process.env.PATH}`, FAKE_GH: this.ghData };
    for (const k of ["GITHUB_SERVER_URL", "GITHUB_REPOSITORY", "GH_TOKEN", "GITHUB_TOKEN"]) delete env[k];
    Object.assign(env, extraEnv);
    const r = spawnSync(process.execPath, [script, ...args], { cwd: this.dir, env, encoding: "utf8", timeout: 30_000 });
    Object.assign(this.data, JSON.parse(fs.readFileSync(this.ghData, "utf8")));
    return { code: r.status ?? 1, stdout: r.stdout, stderr: r.stderr };
  }

  plan(code = 0): any {
    const r = this.run(["plan"]);
    assert.equal(r.code, code, r.stderr);
    return JSON.parse(r.stdout);
  }
}

test("releases: the first release is 0.1.0", { timeout: 60_000 }, () => {
  const repo = new Repo();
  repo.commit("Start");
  const sha = repo.commit("CLI: something");
  repo.ci("success");
  const p = repo.plan();
  assert.equal(p.release, true, p.reason);
  assert.equal(p.version, "0.1.0");
  assert.equal(p.tag, "v0.1.0");
  assert.equal(p.sha, sha);
});

test("releases: no changes since the last release make no release", { timeout: 60_000 }, () => {
  const repo = new Repo();
  repo.commit("Start");
  repo.tag("v0.1.0");
  repo.ci("success");
  const p = repo.plan();
  assert.equal(p.release, false);
  assert.match(p.reason, /no changes since v0\.1\.0/);
});

test("releases: nothing is released from a main whose CI hasn't passed", { timeout: 60_000 }, () => {
  const repo = new Repo();
  repo.commit("Start");
  repo.tag("v0.1.0");
  repo.commit("CLI: something");
  for (const state of ["failure", "in_progress", undefined] as const) {
    if (state) repo.ci(state);
    else repo.data.runs = {};
    const p = repo.plan(1);
    assert.equal(p.release, false, `CI ${state ?? "never ran"}`);
    assert.match(p.reason, /CI/);
  }
});

test("releases: a run held back by CI says so and doesn't pass as a clean run", { timeout: 60_000 }, () => {
  const repo = new Repo();
  repo.commit("Start");
  repo.tag("v0.1.0");
  repo.issue(7, "A bug", ["bug"]);
  repo.commit("CLI: something\n\nFixes #7");
  for (const state of ["failure", "in_progress"] as const) {
    repo.ci(state);
    const r = repo.run(["plan"]);
    assert.equal(r.code, 1, `CI ${state}: held back is not a clean pass`);
    assert.match(r.stderr, /CI/);
    assert.equal(JSON.parse(r.stdout).release, false);
  }
  // Nothing to release is not being held back, so it passes quietly.
  const quiet = new Repo();
  quiet.commit("Start");
  quiet.tag("v0.1.0");
  const q = quiet.run(["plan"]);
  assert.equal(q.code, 0, q.stderr);
  assert.equal(JSON.parse(q.stdout).release, false);
});

test("releases: the version bump follows the labels of the issues the release closes", { timeout: 60_000 }, () => {
  const cases: [string, string[][], string][] = [
    ["v0.3.1", [], "0.3.2"], // a change that closes no issue
    ["v0.3.1", [["bug"]], "0.3.2"],
    ["v0.3.1", [[]], "0.3.2"],
    ["v0.3.1", [["bug"], ["enhancement"]], "0.4.0"],
    ["v0.3.1", [["breaking"]], "0.4.0"],
    ["v1.2.3", [["bug"]], "1.2.4"],
    ["v1.2.3", [["enhancement"]], "1.3.0"],
    ["v1.2.3", [["enhancement"], ["breaking", "bug"]], "2.0.0"],
  ];
  for (const [last, issues, expected] of cases) {
    const repo = new Repo();
    repo.commit("Start");
    repo.tag("v0.1.0");
    repo.commit("Older");
    repo.tag(last);
    if (issues.length === 0) repo.commit("Docs: a change with no issue");
    issues.forEach((labels, i) => {
      repo.issue(10 + i, `Issue ${i}`, labels);
      repo.commit(`Area: change ${i}\n\nFixes #${10 + i}`);
    });
    repo.ci("success");
    const p = repo.plan();
    assert.equal(p.version, expected, `${last} with ${JSON.stringify(issues)}`);
    assert.equal(p.tag, `v${expected}`);
  }
});

test("releases: the notes list closed issues, new behavior apart from fixes, and changes with no issue", { timeout: 60_000 }, () => {
  const repo = new Repo();
  repo.commit("Start");
  repo.tag("v0.1.0");
  repo.issue(5, "Ctrl keys are lost when they arrive together", ["bug"]);
  repo.issue(6, "freehold has no --version", ["enhancement"]);
  repo.commit("Keys: keep Ctrl keys that arrive together\n\nFixes #5");
  repo.git("checkout", "-q", "-b", "feature");
  repo.commit("CLI: add --version\n\nFixes #6");
  repo.git("checkout", "-q", "main");
  repo.git("merge", "-q", "--no-ff", "feature", "-m", "Merge branch 'feature'");
  repo.commit("Docs: fix a typo");
  repo.ci("success");
  const p = repo.plan();
  assert.deepEqual([...p.issues].sort(), [5, 6]);
  const notes: string = p.notes;
  const newAt = notes.indexOf("freehold has no --version (#6)");
  const fixAt = notes.indexOf("Ctrl keys are lost when they arrive together (#5)");
  const otherAt = notes.indexOf("Docs: fix a typo");
  assert.ok(newAt >= 0 && fixAt >= 0 && otherAt >= 0, notes);
  assert.ok(newAt < fixAt && fixAt < otherAt, `new behavior, then fixes, then other changes\n${notes}`);
  assert.ok(!notes.includes("Merge branch"), `merges aren't listed\n${notes}`);
  assert.ok(!notes.includes("Keys: keep Ctrl keys"), `a change that closed an issue is listed by its issue\n${notes}`);
});

test("releases: each closed issue is told which release it shipped in, once", { timeout: 60_000 }, () => {
  const repo = new Repo();
  repo.commit("Start");
  repo.tag("v0.1.0");
  repo.issue(5, "A bug", ["bug"]);
  repo.issue(6, "A feature", ["enhancement"]);
  repo.commit("Area: fix\n\nFixes #5");
  repo.commit("Area: feature\n\nCloses #6");
  repo.tag("v0.2.0");
  // Once in Actions, where the comment links to the release, then again.
  for (const env of [{ GITHUB_REPOSITORY: "aaddrick/freehold", GITHUB_SERVER_URL: "https://github.com" }, {}]) {
    const r = repo.run(["announce", "v0.2.0"], env);
    assert.equal(r.code, 0, r.stderr);
  }
  for (const n of [5, 6]) {
    const comments = repo.data.issues[n].comments ?? [];
    assert.equal(comments.length, 1, `#${n}: ${JSON.stringify(comments)}`);
    assert.match(comments[0], /v0\.2\.0/);
  }
});
