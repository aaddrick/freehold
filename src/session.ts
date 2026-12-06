import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { ensureHome, homeDir } from "./config.js";

export interface SessionMeta {
  id: string;
  cwd: string;
  created: string;
  updated: string;
  title: string;
  model: string;
  costUsd: number;
  elapsedMs: number;
  turns?: number;
}

export interface SessionPaths {
  dir: string;
  transcript: string;
  meta: string;
  journal: string;
}

export function sessionPaths(id: string): SessionPaths {
  const dir = path.join(homeDir(), "sessions", id);
  return {
    dir,
    transcript: path.join(dir, "transcript.json"),
    meta: path.join(dir, "meta.json"),
    journal: path.join(dir, "journal.jsonl"),
  };
}

export function newSessionId(): string {
  const d = new Date();
  const stamp = d.toISOString().slice(0, 19).replace(/[-:T]/g, "");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

export function createSession(cwd: string, model: string): SessionMeta {
  ensureHome();
  const id = newSessionId();
  const p = sessionPaths(id);
  fs.mkdirSync(p.dir, { recursive: true });
  const now = new Date().toISOString();
  const meta: SessionMeta = { id, cwd, created: now, updated: now, title: "", model, costUsd: 0, elapsedMs: 0 };
  saveMeta(meta);
  fs.writeFileSync(p.transcript, "[]\n");
  return meta;
}

export function saveMeta(meta: SessionMeta): void {
  meta.updated = new Date().toISOString();
  fs.writeFileSync(sessionPaths(meta.id).meta, JSON.stringify(meta, null, 2) + "\n");
}

export function loadMeta(id: string): SessionMeta | null {
  try {
    return JSON.parse(fs.readFileSync(sessionPaths(id).meta, "utf8"));
  } catch {
    return null;
  }
}

/** Sessions newest first; only those for `cwd` unless cwd is null. */
export function listSessions(cwd: string | null): SessionMeta[] {
  const root = path.join(homeDir(), "sessions");
  let ids: string[] = [];
  try {
    ids = fs.readdirSync(root);
  } catch {
    return [];
  }
  return ids
    .map(loadMeta)
    .filter((m): m is SessionMeta => !!m && (cwd === null || m.cwd === cwd))
    .sort((a, b) => b.updated.localeCompare(a.updated));
}

function gitRoot(cwd: string): string | null {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return null;
  }
}

function readIf(file: string): string | null {
  try {
    const s = fs.readFileSync(file, "utf8").trim();
    return s ? s : null;
  } catch {
    return null;
  }
}

/**
 * The environment block sent with the first message of a session: where the
 * model is, plus every AGENTS.md from the repo root down to cwd (CLAUDE.md
 * where a directory has none) and the user's global ~/.freehold/AGENTS.md.
 */
export function environmentContext(cwd: string): string {
  const root = gitRoot(cwd);
  const lines = [
    "<environment>",
    `cwd: ${cwd}`,
    `os: ${os.type()} ${os.release()} (${os.arch()})`,
    `shell: ${process.env.SHELL ?? "bash"} (commands run in bash -c)`,
    `date: ${new Date().toISOString().slice(0, 10)}`,
    `git root: ${root ?? "(not a git repository)"}`,
    "</environment>",
  ];
  const docs: string[] = [];
  const global = readIf(path.join(homeDir(), "AGENTS.md"));
  if (global) docs.push(`<agents_md path="${path.join(homeDir(), "AGENTS.md")}">\n${global}\n</agents_md>`);
  const dirs: string[] = [];
  let d = cwd;
  const stop = root ?? cwd;
  while (true) {
    dirs.unshift(d);
    if (d === stop || path.dirname(d) === d) break;
    d = path.dirname(d);
  }
  for (const dir of dirs) {
    for (const name of ["AGENTS.md", "CLAUDE.md"]) {
      const f = path.join(dir, name);
      const s = readIf(f);
      if (s) {
        docs.push(`<agents_md path="${f}">\n${s}\n</agents_md>`);
        break;
      }
    }
  }
  return [...lines, ...docs].join("\n");
}
