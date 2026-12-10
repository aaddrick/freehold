#!/usr/bin/env node
// Plans and announces releases. The Release workflow (.github/workflows/release.yml)
// runs it on main; see docs/releasing.md.
//
//   node scripts/release.mjs plan            JSON on stdout: { release, reason, version, tag, sha, issues, notes }
//   node scripts/release.mjs announce vX.Y.Z  comment on each issue the release closed, once
//   node scripts/release.mjs trust           in Actions: check npm trusts this run to publish, before publishing
//   node scripts/release.mjs installed X.Y.Z  after publishing: install X.Y.Z from npm and run it, waiting for npm
//
// plan and announce read the git history of the current folder and ask GitHub
// through `gh`.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const PACKAGE = "@aaddrick/freehold";
const FIRST = "0.1.0";
const CLOSES = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi;

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const gh = (...args) => execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const ghJson = (...args) => JSON.parse(gh(...args));

const parse = (v) => v.replace(/^v/, "").split(".").map(Number);
const valid = (tag) => /^v\d+\.\d+\.\d+$/.test(tag);
const newer = (a, b) => {
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
};

/** The newest vX.Y.Z tag reachable from `ref`, if any. */
function lastTag(ref) {
  const tags = git("tag", "--merged", ref, "--list", "v*").split("\n").filter(valid);
  return tags.reduce((best, t) => (!best || newer(t, best) ? t : best), undefined);
}

/** Commits after `from` up to `to`, without merges: { sha, subject, issues }. */
function commits(from, to) {
  const range = from ? `${from}..${to}` : to;
  const out = git("log", "--no-merges", "--format=%H%x1f%s%x1f%B%x1e", range);
  return out
    .split("\x1e")
    .map((c) => c.trim())
    .filter(Boolean)
    .map((c) => {
      const [sha, subject, body] = c.split("\x1f");
      return { sha, subject, issues: [...new Set([...body.matchAll(CLOSES)].map((m) => Number(m[1])))] };
    });
}

function issue(n) {
  try {
    const i = ghJson("issue", "view", String(n), "--json", "number,title,labels,state");
    return { number: n, title: i.title, labels: i.labels.map((l) => l.name) };
  } catch {
    return { number: n, title: `#${n}`, labels: [] }; // gone or in another repo: still list it
  }
}

function bump(from, issues) {
  if (!from) return FIRST;
  const [major, minor, patch] = parse(from);
  const has = (label) => issues.some((i) => i.labels.includes(label));
  if (has("breaking")) return major >= 1 ? `${major + 1}.0.0` : `${major}.${minor + 1}.0`;
  if (has("enhancement")) return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

function notes(version, issues, others) {
  const isNew = (i) => i.labels.includes("enhancement") || i.labels.includes("breaking");
  const line = (i) => `- ${i.title} (#${i.number})${i.labels.includes("breaking") ? " **(breaking)**" : ""}`;
  const sections = [
    ["New", issues.filter(isNew).map(line)],
    ["Fixes", issues.filter((i) => !isNew(i)).map(line)],
    ["Other changes", others.map((c) => `- ${c.subject} (${c.sha.slice(0, 7)})`)],
  ];
  const body = sections.filter(([, lines]) => lines.length).map(([title, lines]) => `## ${title}\n\n${lines.join("\n")}`);
  return [...body, `Install: \`npm install -g ${PACKAGE}@${version}\``].join("\n\n") + "\n";
}

/** Has CI finished green on this commit? Returns a reason when it hasn't. */
function ciProblem(sha) {
  let runs;
  try {
    runs = ghJson("run", "list", "--workflow", "ci.yml", "--commit", sha, "--json", "status,conclusion", "--limit", "20");
  } catch (err) {
    return `couldn't read CI for ${sha.slice(0, 7)}: ${String(err.stderr || err.message).trim()}`;
  }
  if (runs.length === 0) return `CI hasn't run on ${sha.slice(0, 7)}`;
  const latest = runs[0];
  if (latest.status !== "completed") return `CI is still running on ${sha.slice(0, 7)}`;
  if (latest.conclusion !== "success") return `CI ${latest.conclusion} on ${sha.slice(0, 7)}`;
}

function plan() {
  const sha = git("rev-parse", "HEAD");
  const from = lastTag(sha);
  const changes = commits(from, sha);
  if (from && changes.length === 0) return { release: false, reason: `no changes since ${from}`, sha };
  // Held back: there was something to release, but CI hasn't said it's good.
  const problem = ciProblem(sha);
  if (problem) return { release: false, blocked: true, reason: problem, sha };
  const numbers = [...new Set(changes.flatMap((c) => c.issues))].sort((a, b) => a - b);
  const issues = numbers.map(issue);
  const version = bump(from, issues);
  const others = changes.filter((c) => c.issues.length === 0);
  return { release: true, reason: from ? `changes since ${from}` : "first release", version, tag: `v${version}`, sha, from: from ?? null, issues: numbers, notes: notes(version, issues, others) };
}

function announce(tag) {
  if (!valid(tag)) throw new Error(`not a release tag: ${tag}`);
  const from = lastTag(`${tag}^`);
  const numbers = [...new Set(commits(from, tag).flatMap((c) => c.issues))];
  const version = tag.slice(1);
  const repo = process.env.GITHUB_REPOSITORY;
  const link = repo ? `[${tag}](${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${repo}/releases/tag/${tag})` : tag;
  const marker = `<!-- freehold-release ${tag} -->`;
  for (const n of numbers) {
    let comments;
    try {
      comments = ghJson("issue", "view", String(n), "--json", "comments").comments;
    } catch {
      continue; // not an issue in this repo
    }
    if (comments.some((c) => c.body.includes(marker))) continue;
    gh("issue", "comment", String(n), "--body", `Released in ${link}: \`npm install -g ${PACKAGE}@${version}\`\n\n${marker}`);
    process.stderr.write(`commented on #${n}\n`);
  }
}

const TRUST_HOW = `set it up on npmjs.com (${PACKAGE}, Settings, Trusted publishing, GitHub Actions: aaddrick / freehold / release.yml) or with \`npm trust github ${PACKAGE} --file release.yml --repo aaddrick/freehold --allow-publish\`; see docs/releasing.md`;

/**
 * Does npm trust this Actions run to publish PACKAGE? Makes the same token
 * exchange `npm publish` makes. npm quietly falls back to no credentials when
 * the exchange fails and then reports a 404, so ask first and say why.
 * Returns a one-line reason when it doesn't.
 */
async function trustProblem() {
  const registry = process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org/";
  const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: requestToken } = process.env;
  if (!url || !requestToken) return "no GitHub identity token to show npm for trusted publishing: the job needs the `id-token: write` permission";
  const answer = async (res) => {
    const text = await res.text().catch(() => "");
    let message;
    try {
      message = JSON.parse(text).message;
    } catch {}
    return `${res.status}${message || text ? `: ${String(message || text).replace(/\s+/g, " ").trim().slice(0, 300)}` : ""}`;
  };
  let idToken;
  try {
    const u = new URL(url);
    u.searchParams.set("audience", `npm:${new URL(registry).hostname}`);
    const res = await fetch(u, { headers: { Accept: "application/json", Authorization: `Bearer ${requestToken}` } });
    if (!res.ok) return `GitHub wouldn't hand out an identity token for trusted publishing (${await answer(res)})`;
    idToken = (await res.json()).value;
  } catch (err) {
    return `couldn't get a GitHub identity token for trusted publishing: ${err.message}`;
  }
  if (!idToken) return "GitHub's identity token answer had no token in it";
  const exchange = new URL(`/-/npm/v1/oidc/token/exchange/package/${PACKAGE.replace("/", "%2f")}`, registry);
  let res;
  try {
    res = await fetch(exchange, { method: "POST", headers: { Accept: "application/json", Authorization: `Bearer ${idToken}` } });
  } catch (err) {
    return `couldn't reach ${exchange.host} to check trusted publishing: ${err.message}`;
  }
  if (!res.ok) return `npm doesn't trust this run to publish ${PACKAGE}: trusted publishing isn't in place (npm answered ${await answer(res)}). To fix it, ${TRUST_HOW}`;
  const body = await res.json().catch(() => ({}));
  if (!body.token) return `npm accepted the trusted publishing exchange for ${PACKAGE} but sent no token back`;
}

/** Run a command; resolves to { code, out } with stdout and stderr together. */
function run(cmd, args, opts) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", (err) => resolve({ code: 1, out: err.message }));
    child.on("close", (code) => resolve({ code: code ?? 1, out }));
  });
}

/** npm's failure in one line: "ETARGET: No matching version found for ...". */
function npmAnswer(out, code) {
  const errors = out
    .split("\n")
    .map((l) => l.match(/^npm (?:error|ERR!)\s*(.*)$/)?.[1]?.trim())
    .filter((l) => l && !/complete log of this run/i.test(l));
  const errCode = errors.map((l) => l.match(/^code (\S+)$/)?.[1]).find(Boolean);
  const message = errors.find((l) => !/^code \S+$/.test(l))?.replace(/^[a-z]+ (?=[A-Z])/, "");
  if (errCode || message) return [errCode, message].filter(Boolean).join(": ");
  return out.trim().split("\n").at(-1) || `npm exited with ${code}`;
}

const duration = (s) => (s % 60 === 0 ? `${s / 60} minute${s === 60 ? "" : "s"}` : `${s}s`);

/**
 * Install PACKAGE@version from npm into a throwaway prefix and check that it
 * runs and reports that version. npm can take minutes after a publish before a
 * new version installs, and it caches package metadata for five minutes, so
 * keep trying with fresh metadata, saying why each attempt failed.
 * Returns { ok, message }, the message being one line.
 */
async function installed(version) {
  const wait = Number(process.env.RELEASE_INSTALL_WAIT || 600);
  const every = Number(process.env.RELEASE_INSTALL_EVERY || 15);
  const spec = `${PACKAGE}@${version}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freehold-installed-"));
  const deadline = Date.now() + wait * 1000;
  try {
    for (let attempt = 1; ; attempt++) {
      const r = await run("npm", ["install", "--global", "--prefix", dir, spec, "--prefer-online", "--no-audit", "--no-fund"], { cwd: dir });
      if (r.code === 0) break;
      const why = npmAnswer(r.out, r.code);
      if (Date.now() + every * 1000 > deadline) {
        return { ok: false, message: `${spec} still couldn't be installed from npm after ${duration(wait)} (${attempt} attempts); npm answered ${why}` };
      }
      process.stderr.write(`attempt ${attempt}: ${spec} isn't installable yet (${why}); trying again in ${every}s\n`);
      await new Promise((resolve) => setTimeout(resolve, every * 1000));
    }
    const bin = path.join(dir, "bin", "freehold");
    const v = await run(bin, ["--version"], { cwd: dir });
    const printed = v.out.trim();
    if (v.code !== 0 || printed !== version) {
      return { ok: false, message: `${spec} installed, but \`freehold --version\` ${v.code !== 0 ? `exited with ${v.code}` : "printed"} ${JSON.stringify(printed.split("\n").at(-1) ?? "")} instead of ${version}` };
    }
    const h = await run(bin, ["--help"], { cwd: dir });
    if (h.code !== 0) return { ok: false, message: `${spec} installed, but \`freehold --help\` exited with ${h.code}: ${h.out.trim().split("\n").at(-1) ?? ""}` };
    return { ok: true, message: `${spec} installs from npm and runs: \`freehold --version\` printed ${version}` };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const [cmd, arg] = process.argv.slice(2);
if (cmd === "plan") {
  const p = plan();
  process.stdout.write(JSON.stringify(p, null, 2) + "\n");
  // Being held back isn't a clean pass, so don't report one: fail the run.
  // Having nothing to release is not being held back, so that still passes.
  if (p.blocked) {
    process.stderr.write(`no release: ${p.reason}\n`);
    process.exit(1);
  }
} else if (cmd === "announce" && arg) announce(arg);
else if (cmd === "trust") {
  const problem = await trustProblem();
  if (problem) {
    process.stderr.write(`${problem}\n`);
    process.exit(1);
  }
  process.stdout.write(`npm trusts this run to publish ${PACKAGE}\n`);
} else if (cmd === "installed" && arg) {
  const r = await installed(arg.replace(/^v/, ""));
  (r.ok ? process.stdout : process.stderr).write(`${r.message}\n`);
  if (!r.ok) process.exit(1);
} else {
  process.stderr.write("usage: release.mjs plan | announce vX.Y.Z | trust | installed X.Y.Z\n");
  process.exit(2);
}
