import fs from "node:fs";
import path from "node:path";
import { EFFORTS, type Config, type Effort } from "./config.js";
import { MODELS } from "./pricing.js";
import { extensionDirs, parseFrontMatter } from "./skills.js";

/**
 * Agent definitions: markdown files with front matter, in `agents/` folders
 * next to `skills/` (same search path; Claude Code's .claude/agents files
 * work). The body is added to the system prompt; front matter can pick the
 * model, effort, limits, and which MCP servers and hooks the session gets.
 *
 *   ---
 *   name: reviewer
 *   description: Reviews a diff for bugs; read-only
 *   model: sonnet          # alias (opus|sonnet|haiku), full id, or inherit
 *   effort: medium
 *   max_turns: 40
 *   max_cost_usd: 1.5
 *   mcp: github            # true (default), false, or a list of server names
 *   hooks: false           # default true
 *   ---
 *   You review code. ...
 */
export interface AgentDefinition {
  name: string;
  description: string;
  path: string;
  /** Instructions added to the system prompt. */
  prompt: string;
  model?: string;
  effort?: Effort;
  maxTurns?: number;
  maxCostUsd?: number;
  /** true = all configured servers, false = none, list = only these. */
  mcp: boolean | string[];
  hooks: boolean;
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/;

/** Map opus/sonnet/haiku to the newest model of that family we know a price for. */
export function resolveModelAlias(model: string): string | undefined {
  const m = model.trim();
  if (!m || m === "inherit") return undefined;
  if (/^(opus|sonnet|haiku|fable)$/.test(m)) return MODELS.find((id) => id.startsWith(`claude-${m}-`)) ?? m;
  return m;
}

function list(v: string): string[] {
  return v.replace(/^\[|\]$/g, "").split(",").map((x) => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
}

function bool(v: string | undefined, dflt: boolean): boolean {
  if (v === undefined || v === "") return dflt;
  return !/^(false|no|off|0)$/i.test(v.trim());
}

function num(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function parseAgentFile(file: string, fallbackName = path.basename(file).replace(/\.md$/i, "")): AgentDefinition {
  const { data, body } = parseFrontMatter(fs.readFileSync(file, "utf8"));
  const name = (data.name || fallbackName).trim();
  const effort = (data.effort ?? data.reasoning_effort)?.trim();
  if (effort && !EFFORTS.includes(effort as Effort)) throw new Error(`${file}: effort must be one of ${EFFORTS.join(", ")}`);
  const mcpRaw = (data.mcp ?? data.mcp_servers)?.trim();
  return {
    name,
    description: (data.description ?? "").trim(),
    path: file,
    prompt: body.trim(),
    model: data.model ? resolveModelAlias(data.model) : undefined,
    effort: (effort || undefined) as Effort | undefined,
    maxTurns: num(data.max_turns),
    maxCostUsd: num(data.max_cost_usd ?? data.max_cost),
    mcp: mcpRaw === undefined || mcpRaw === "" ? true : /^(true|false|yes|no|on|off)$/i.test(mcpRaw) ? bool(mcpRaw, true) : list(mcpRaw),
    hooks: bool(data.hooks, true),
  };
}

export function discoverAgents(cwd: string, gitRoot: string | null): AgentDefinition[] {
  const found = new Map<string, AgentDefinition>();
  for (const dir of extensionDirs("agents", cwd, gitRoot)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".md")).sort();
    } catch {
      continue;
    }
    for (const n of entries) {
      try {
        const def = parseAgentFile(path.join(dir, n));
        if (NAME.test(def.name)) found.set(def.name, def);
      } catch {
        // an unreadable or invalid file is skipped; --agent with its path reports why
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** `spec` is a name from discoverAgents, or a path to a .md file. */
export function resolveAgent(spec: string, cwd: string, gitRoot: string | null): AgentDefinition {
  const looksLikePath = spec.includes("/") || spec.toLowerCase().endsWith(".md");
  if (looksLikePath) {
    const file = path.resolve(cwd, spec.replace(/^~(?=\/)/, process.env.HOME ?? "~"));
    if (!fs.existsSync(file)) throw new Error(`no agent file ${file}`);
    return parseAgentFile(file);
  }
  const all = discoverAgents(cwd, gitRoot);
  const def = all.find((a) => a.name === spec);
  if (!def) {
    const names = all.map((a) => a.name);
    throw new Error(`no agent named "${spec}"${names.length ? ` (available: ${names.join(", ")})` : " (none found in agents/ folders)"}`);
  }
  return def;
}

/** Config overrides from a definition; CLI flags are applied on top of these. */
export function agentOverrides(def: AgentDefinition): Partial<Config> {
  const o: Partial<Config> = {};
  if (def.model) o.model = def.model;
  if (def.effort) o.reasoning_effort = def.effort;
  if (def.maxTurns) o.max_turns = def.maxTurns;
  if (def.maxCostUsd) o.max_cost_usd = def.maxCostUsd;
  return o;
}

/** Narrow the configured MCP servers to what the definition allows. */
export function agentMcpServers(def: AgentDefinition | undefined, servers: Config["mcp_servers"]): { servers: Config["mcp_servers"]; missing: string[] } {
  if (!def || def.mcp === true) return { servers, missing: [] };
  if (def.mcp === false) return { servers: {}, missing: [] };
  const out: Config["mcp_servers"] = {};
  const missing: string[] = [];
  for (const n of def.mcp) {
    if (servers[n]) out[n] = servers[n]!;
    else missing.push(n);
  }
  return { servers: out, missing };
}

/**
 * What a session starts: the definition narrows MCP servers and can turn
 * hooks off; --no-mcp / --no-hooks turn them off whatever the definition says.
 * Both default to on, sub-agents included (hooks are often safety guards).
 */
export interface ExtensionPlan {
  /** MCP servers to start. */
  servers: Config["mcp_servers"];
  /** Servers the definition names that aren't configured (empty with --no-mcp). */
  missing: string[];
  /** false when MCP is off entirely (flag or `mcp: false`). */
  mcp: boolean;
  hooks: boolean;
  /** Why MCP is off or narrowed, for /status ("" when all configured servers start). */
  mcpWhy: string;
  /** Why hooks are off ("" when on). */
  hooksWhy: string;
}

export function planExtensions(
  def: AgentDefinition | undefined,
  config: Pick<Config, "mcp_servers" | "hooks">,
  flags: { noMcp?: boolean; noHooks?: boolean } = {},
): ExtensionPlan {
  const narrowed = agentMcpServers(def, config.mcp_servers ?? {});
  const mcpOff = flags.noMcp || def?.mcp === false;
  const hooksOff = flags.noHooks || def?.hooks === false;
  return {
    servers: flags.noMcp ? {} : narrowed.servers,
    missing: flags.noMcp ? [] : narrowed.missing,
    mcp: !mcpOff,
    hooks: !hooksOff,
    mcpWhy: flags.noMcp ? "--no-mcp" : mcpOff ? `agent ${def!.name}: mcp: false` : Array.isArray(def?.mcp) ? `agent ${def!.name}: mcp: ${def!.mcp.join(", ") || "[]"}` : "",
    hooksWhy: flags.noHooks ? "--no-hooks" : hooksOff ? `agent ${def!.name}: hooks: false` : "",
  };
}

export function missingServersText(def: AgentDefinition, missing: string[]): string {
  return `agent ${def.name} wants MCP servers that aren't configured: ${missing.join(", ")} (see mcp_servers in config.json)`;
}

/** The definition's mcp/hooks settings when they differ from the defaults, e.g. "mcp: github · hooks: off". */
export function agentExtensionSummary(def: AgentDefinition): string {
  const parts: string[] = [];
  if (def.mcp === false || (Array.isArray(def.mcp) && def.mcp.length === 0)) parts.push("mcp: off");
  else if (Array.isArray(def.mcp)) parts.push(`mcp: ${def.mcp.join(", ")}`);
  if (!def.hooks) parts.push("hooks: off");
  return parts.join(" · ");
}

/** The /status lines for what this session actually started. */
export function extensionStatus(
  plan: ExtensionPlan | undefined,
  mcpStatus: { name: string; state: string; tools: string[] }[],
  hooksConfigured: number,
): { mcp: string; hooks: string } {
  let mcp: string;
  const started = mcpStatus.filter((s) => s.state !== "disabled");
  if (started.length) {
    const ok = started.filter((s) => s.state === "connected");
    mcp = `${ok.length}/${started.length} connected: ${started.map((s) => `${s.name}${s.state === "connected" ? ` (${s.tools.length} tools)` : ` (${s.state})`}`).join(", ")}`;
  } else mcp = plan && !plan.mcp ? "off" : "none started";
  if (plan?.mcpWhy) mcp += ` (${plan.mcpWhy})`;
  if (plan?.missing.length) mcp += ` · not configured: ${plan.missing.join(", ")}`;
  const hooks = plan && !plan.hooks ? `off (${plan.hooksWhy})` : hooksConfigured ? `on (${hooksConfigured} configured)` : "none configured";
  return { mcp, hooks };
}

/** The list shown to the model in its first message, so it can start them as sub-agents. */
export function agentsBlock(defs: AgentDefinition[]): string | null {
  if (!defs.length) return null;
  const lines = defs.map((d) => `- ${d.name}${d.description ? `: ${d.description}` : ""}${d.model ? ` (model ${d.model})` : ""}`);
  return `Agent definitions, for sub-agents (\`freehold -p --agent NAME "task"\`):\n${lines.join("\n")}`;
}
