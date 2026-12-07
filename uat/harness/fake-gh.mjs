#!/usr/bin/env node
// A stand-in for the GitHub CLI, for the release tests. It answers from a JSON
// file named by FAKE_GH:
//   { "runs": { "<sha>": [{ "status": "completed", "conclusion": "success" }] },
//     "issues": { "5": { "title": "...", "labels": ["bug"], "comments": ["..."] } } }
// and supports only what the release script asks for:
//   gh run list --workflow W --commit SHA --json status,conclusion [--limit N]
//   gh issue view N --json number,title,labels,state,comments
//   gh issue comment N --body TEXT     (added to the file, so later calls see it)
// Unknown commands exit 1.
import fs from "node:fs";

const file = process.env.FAKE_GH;
const data = JSON.parse(fs.readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const out = (v) => process.stdout.write(JSON.stringify(v) + "\n");

if (args[0] === "run" && args[1] === "list") {
  out((data.runs ?? {})[opt("--commit")] ?? []);
} else if (args[0] === "issue" && args[1] === "view") {
  const n = args[2];
  const issue = (data.issues ?? {})[n];
  if (!issue) {
    process.stderr.write(`GraphQL: Could not resolve to an issue or pull request with the number of ${n}.\n`);
    process.exit(1);
  }
  out({
    number: Number(n),
    title: issue.title,
    state: issue.state ?? "CLOSED",
    labels: (issue.labels ?? []).map((name) => ({ name })),
    comments: (issue.comments ?? []).map((body) => ({ body })),
  });
} else if (args[0] === "issue" && args[1] === "comment") {
  const issue = (data.issues ?? {})[args[2]];
  if (!issue) process.exit(1);
  (issue.comments ??= []).push(opt("--body"));
  fs.writeFileSync(file, JSON.stringify(data));
} else {
  process.stderr.write(`fake gh: unsupported: gh ${args.join(" ")}\n`);
  process.exit(1);
}
