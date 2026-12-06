import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderConfig } from "./providers.js";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface Config {
  model: string;
  reasoning_effort: Effort;
  bash_timeout_s: number;
  /** Max characters of a single command's output returned to the model. */
  tool_output_max_chars: number;
  max_tokens: number;
  /** Stop a turn after this many model calls (null = unbounded). */
  max_turns: number | null;
  /** How deep sub-agents (`freehold -p` started from a session) may nest. 0 turns them off. */
  max_agent_depth: number;
  /** Stop when the session cost reaches this many USD (null = unbounded). */
  max_cost_usd: number | null;
  show_thinking: boolean;
  /** bell | off: ring the terminal bell after turns longer than 30 s. */
  notify: "bell" | "off";
  /** Server-side refusal fallback (on by default; see README). */
  fallbacks: boolean;
  /** MCP servers whose tools are offered to the model as mcp__<server>__<tool>. */
  mcp_servers: Record<string, McpServerConfig>;
  /** Shell hooks run at points in the loop (see README and src/hooks.ts). */
  hooks: HooksConfig;
  /**
   * OpenAI-compatible endpoints, used for models named NAME/model. Merged
   * over the built-in openai, ollama and lmstudio entries.
   */
  providers: Record<string, Partial<ProviderConfig>>;
}

export type McpServerConfig =
  | {
      type?: "stdio";
      command: string;
      args?: string[];
      env?: Record<string, string>;
      cwd?: string;
      disabled?: boolean;
    }
  | {
      /** "http" (streamable HTTP, the default with a url) or "sse". */
      type?: "http" | "sse";
      url: string;
      headers?: Record<string, string>;
      disabled?: boolean;
    };

export const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * One hook. `matcher` is a regex tested against the tool name (PreToolUse and
 * PostToolUse only; omitted or "*" matches every tool). The Claude Code shape
 * `{ matcher, hooks: [{ type: "command", command }] }` is accepted too.
 */
export interface HookSpec {
  matcher?: string;
  command?: string;
  timeout_s?: number;
  hooks?: { type?: "command"; command: string; timeout?: number; timeout_s?: number }[];
}
export type HooksConfig = Partial<Record<HookEvent, HookSpec[]>>;

export const DEFAULT_CONFIG: Config = {
  model: "claude-opus-5-5",
  reasoning_effort: "high",
  bash_timeout_s: 120,
  tool_output_max_chars: 30_000,
  max_tokens: 64_000,
  max_turns: null,
  max_agent_depth: 2,
  max_cost_usd: null,
  show_thinking: false,
  notify: "bell",
  fallbacks: true,
  mcp_servers: {},
  hooks: {},
  providers: {},
};

export function homeDir(): string {
  return process.env.FREEHOLD_HOME || path.join(os.homedir(), ".freehold");
}

export function ensureHome(): string {
  const h = homeDir();
  fs.mkdirSync(path.join(h, "sessions"), { recursive: true });
  return h;
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  const file = path.join(homeDir(), "config.json");
  let user: Partial<Config> = {};
  try {
    user = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // missing or unreadable config: defaults apply
  }
  return { ...DEFAULT_CONFIG, ...user, ...overrides };
}
