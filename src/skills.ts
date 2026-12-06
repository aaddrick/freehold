import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { homeDir } from "./config.js";

/**
 * Skills are folders holding a SKILL.md: YAML front matter with `name` and
 * `description`, then instructions. The model sees the list (name,
 * description, path) in the environment block and reads a SKILL.md with the
 * shell when it wants one; the user can also run one as `/<name> [args]`.
 *
 * Searched, later entries overriding earlier ones with the same name:
 *   ~/.claude/skills, ~/.freehold/skills,
 *   then for each folder from the git root down to cwd: .claude/skills, .freehold/skills
 */
export interface Skill {
  name: string;
  description: string;
  /** Absolute path to SKILL.md. */
  path: string;
  /** The instructions after the front matter. */
  body: string;
}

/** Minimal front matter: `key: value` lines, quoted or not, plus `>`/`|` blocks. */
export function parseFrontMatter(src: string): { data: Record<string, string>; body: string } {
  const m = src.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!m) return { data: {}, body: src };
  const data: Record<string, string> = {};
  const lines = m[1]!.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i]!.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let value = kv[2]!.trim();
    if (value === ">" || value === "|" || value === ">-" || value === "|-") {
      const block: string[] = [];
      while (i + 1 < lines.length && /^\s+\S|^\s*$/.test(lines[i + 1]!)) block.push(lines[++i]!.trim());
      value = block.join(value.startsWith(">") ? " " : "\n").trim();
    } else if (value === "" && /^\s*-\s/.test(lines[i + 1] ?? "")) {
      // A YAML-style list ("key:" then "- item" lines) becomes "a, b".
      const items: string[] = [];
      while (i + 1 < lines.length && /^\s*-\s/.test(lines[i + 1]!)) items.push(lines[++i]!.replace(/^\s*-\s+/, "").trim().replace(/^(["'])(.*)\1$/, "$2"));
      value = items.join(", ");
    } else if (/^(["']).*\1$/.test(value)) {
      value = value.slice(1, -1);
    }
    data[kv[1]!] = value;
  }
  return { data, body: src.slice(m[0].length) };
}

/**
 * Where `kind` folders ("skills", "agents") are searched, lowest priority
 * first: ~/.claude, ~/.freehold, then .claude and .freehold in every folder
 * from the repo root down to cwd. A later definition with the same name wins.
 */
export function extensionDirs(kind: string, cwd: string, gitRoot: string | null): string[] {
  const dirs = [path.join(os.homedir(), ".claude", kind), path.join(homeDir(), kind)];
  const chain: string[] = [];
  let d = cwd;
  const stop = gitRoot ?? cwd;
  while (true) {
    chain.unshift(d);
    if (d === stop || path.dirname(d) === d) break;
    d = path.dirname(d);
  }
  for (const c of chain) dirs.push(path.join(c, ".claude", kind), path.join(c, ".freehold", kind));
  return [...new Set(dirs)];
}

export function discoverSkills(cwd: string, gitRoot: string | null): Skill[] {
  const found = new Map<string, Skill>();
  for (const dir of extensionDirs("skills", cwd, gitRoot)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      const file = path.join(dir, e.name, "SKILL.md");
      let src: string;
      try {
        src = fs.readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const { data, body } = parseFrontMatter(src);
      const name = (data.name || e.name).trim();
      if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/.test(name)) continue;
      found.set(name, { name, description: (data.description ?? "").trim(), path: file, body: body.trim() });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** The block listed in the environment context. */
export function skillsBlock(skills: Skill[]): string | null {
  if (skills.length === 0) return null;
  const lines = skills.map((s) => `- ${s.name}: ${s.description || "(no description)"} (${s.path})`);
  return [
    "<skills>",
    "Skills are instructions for particular tasks. When one fits, read its SKILL.md with the shell and follow it; files it mentions are relative to its folder.",
    ...lines,
    "</skills>",
  ].join("\n");
}

/** The message sent when the user runs `/<name> [args]`. */
export function skillInvocation(skill: Skill, args: string): string {
  const dir = path.dirname(skill.path);
  return `<skill name="${skill.name}" path="${skill.path}">\n${skill.body.replaceAll("$ARGUMENTS", args).replaceAll("${SKILL_DIR}", dir)}\n</skill>\n\nThe user ran the skill /${skill.name}${args ? ` with: ${args}` : ""}. Follow it.`;
}
