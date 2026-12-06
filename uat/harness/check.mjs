#!/usr/bin/env node
// Checks the acceptance contract. See docs/uat.md.
//
//   node uat/harness/check.mjs intents   every intent has a test, every test names an intent
//   node uat/harness/check.mjs guard     commits that change the existing contract say why and leave src/ alone
//
// guard checks the commits after GUARD_BASE (default: where this branch left
// origin/main, or main). Only files that already exist at the base count as
// the contract, so new intents and tests, and edits to them before they land,
// are free.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const uat = path.join(root, "uat");
const TRAILER = /^Intent-change:\s*\S/im;

function intents() {
  const problems = [];
  const ids = new Map();
  for (const f of fs.readdirSync(path.join(uat, "intents")).filter((f) => f.endsWith(".md"))) {
    const id = f.slice(0, -3);
    const text = fs.readFileSync(path.join(uat, "intents", f), "utf8");
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) problems.push(`uat/intents/${f}: the file name must be a lowercase-dashed id`);
    if (!/^# \S/m.test(text)) problems.push(`uat/intents/${f}: needs a "# Title" line`);
    if (!/^Source: \S/m.test(text)) problems.push(`uat/intents/${f}: needs a "Source: ..." line (an issue, a doc, a user report)`);
    if (!/^- \S/m.test(text)) problems.push(`uat/intents/${f}: needs at least one "- ..." statement of behavior`);
    ids.set(id, 0);
  }
  for (const f of fs.readdirSync(uat).filter((f) => f.endsWith(".test.ts"))) {
    const src = fs.readFileSync(path.join(uat, f), "utf8");
    for (const m of src.matchAll(/\btest\(\s*(["'`])(.*?)\1/g)) {
      const id = m[2].match(/^([a-z0-9-]+): /)?.[1];
      if (!id) problems.push(`uat/${f}: test "${m[2]}" must start with the intent it proves ("intent-id: ...")`);
      else if (!ids.has(id)) problems.push(`uat/${f}: test "${m[2]}" names an intent that doesn't exist (uat/intents/${id}.md)`);
      else ids.set(id, ids.get(id) + 1);
    }
  }
  for (const [id, n] of ids) if (!n) problems.push(`uat/intents/${id}.md: no test proves it (name one "${id}: ...")`);
  report(problems, `${ids.size} intents, each with a test`);
}

const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

function guard() {
  let base = process.env.GUARD_BASE;
  if (!base || /^0+$/.test(base)) {
    for (const ref of ["origin/main", "main"]) {
      try {
        base = git("merge-base", "HEAD", ref);
        break;
      } catch {}
    }
  }
  if (!base) return report([], "no base to compare against; skipped");
  const existing = new Set(git("ls-tree", "-r", "--name-only", base, "uat").split("\n").filter(Boolean));
  const problems = [];
  const commits = git("rev-list", "--no-merges", "--reverse", `${base}..HEAD`).split("\n").filter(Boolean);
  for (const c of commits) {
    const lines = git("diff-tree", "--no-commit-id", "-r", "-M", "--name-status", c).split("\n").filter(Boolean);
    const contract = [];
    const code = [];
    for (const l of lines) {
      const [status, ...paths] = l.split("\t");
      const before = paths[0];
      if (existing.has(before) && /^[MDR]/.test(status)) contract.push(`${status[0]} ${before}`);
      if (paths.some((p) => p.startsWith("src/"))) code.push(paths.at(-1));
    }
    if (!contract.length) continue;
    const msg = git("log", "-1", "--format=%B", c);
    const subject = `${c.slice(0, 7)} ${msg.split("\n")[0]}`;
    if (!TRAILER.test(msg)) problems.push(`${subject}: changes the acceptance contract (${contract.join(", ")}) without an "Intent-change: why" line`);
    if (code.length) problems.push(`${subject}: changes the acceptance contract and src/ in one commit (${code.join(", ")}); change the contract in its own commit`);
  }
  report(problems, `${commits.length} commits since ${base.slice(0, 7)} checked`);
}

function report(problems, ok) {
  if (problems.length) {
    console.error(`✗ acceptance contract:\n${problems.map((p) => `  - ${p}`).join("\n")}\nSee docs/uat.md.`);
    process.exit(1);
  }
  console.log(`✔ acceptance contract: ${ok}`);
}

const cmd = process.argv[2];
if (cmd === "intents") intents();
else if (cmd === "guard") guard();
else {
  console.error("usage: check.mjs intents|guard");
  process.exit(2);
}
