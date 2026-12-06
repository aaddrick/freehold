import fs from "node:fs";
import os from "node:os";
import path from "node:path";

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
  /** Stop when the session cost reaches this many USD (null = unbounded). */
  max_cost_usd: number | null;
  show_thinking: boolean;
  /** bell | off: ring the terminal bell after turns longer than 30 s. */
  notify: "bell" | "off";
  /** Server-side refusal fallback (on by default; see README). */
  fallbacks: boolean;
}

export const DEFAULT_CONFIG: Config = {
  model: "claude-opus-5-5",
  reasoning_effort: "high",
  bash_timeout_s: 120,
  tool_output_max_chars: 30_000,
  max_tokens: 64_000,
  max_turns: null,
  max_cost_usd: null,
  show_thinking: false,
  notify: "bell",
  fallbacks: true,
};

export function homeDir(): string {
  return process.env.FREEHOLD_HOME ?? path.join(os.homedir(), ".freehold");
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
