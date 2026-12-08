import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Config } from "./config.js";
import path from "node:path";
import { runBash, truncateOutput, type BashResult, type DetachedRun } from "./bash.js";
import { JobManager, logTail, type Job } from "./jobs.js";
import { costOf, type UsageLike } from "./pricing.js";
import { UnknownProviderError, allProviders, providerEffort, splitModel, streamChat, type ProviderConfig } from "./providers.js";
import { systemPrompt } from "./prompt.js";
import type { AgentDefinition, ExtensionPlan } from "./agents.js";
import { type Budget, childCost, childEnv, exhausted, reportToParent } from "./subagent.js";
import { Hooks, type HookOutcome, type HookPayload } from "./hooks.js";
import type { McpManager } from "./mcp.js";
import type { HookEvent } from "./config.js";
import os from "node:os";
import { admit, findImages, formatBytes, imageLoad, listedImages, type FoundImage, type SkippedImage } from "./images.js";
import { environmentContext, saveMeta, sessionPaths, type SessionMeta } from "./session.js";

type B = Anthropic.Beta.Messages.BetaMessage;
type ContentParamAny = Anthropic.Beta.Messages.BetaContentBlockParam;
/** User/assistant turns only; the harness never writes system messages. */
export interface MessageParam {
  role: "user" | "assistant";
  content: string | ContentParamAny[];
}
type ContentParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type ToolResult = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type ToolResultContent = Exclude<ToolResult["content"], string | undefined>[number];
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type StreamEvent = Anthropic.Beta.Messages.BetaRawMessageStreamEvent;

/** The slice of the SDK the agent needs; tests pass a fake. */
export interface ModelClient {
  stream(
    params: CreateParams,
    opts: { signal: AbortSignal },
  ): AsyncIterable<StreamEvent> & { finalMessage(): Promise<B> };
}

/**
 * The real client: `NAME/model` ids go to that OpenAI-compatible provider,
 * everything else to the Anthropic API.
 */
export function sdkClient(userProviders: Record<string, Partial<ProviderConfig>> = {}): ModelClient {
  let anthropic: Anthropic | null = null;
  const providers = allProviders(userProviders);
  return {
    stream: (params, opts) => {
      const hit = splitModel(params.model, providers);
      if (hit) return streamChat(params, opts, params.model, hit.model, hit.provider);
      anthropic ??= new Anthropic({ maxRetries: 4 });
      return anthropic.beta.messages.stream(params, { signal: opts.signal });
    },
  };
}

export const BASH_TOOL: Anthropic.Beta.Messages.BetaTool = {
  name: "bash",
  description:
    "Run a shell command with bash -c in the session's working directory. Returns combined stdout and stderr, and the exit code.",
  eager_input_streaming: true,
  input_schema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command to run." },
      description: {
        type: "string",
        description: "A few words saying what the command does, shown to the user as its title.",
      },
      timeout_s: { type: "number", description: "Timeout in seconds (default 120). Ignored for background jobs." },
      run_in_background: {
        type: "boolean",
        description:
          "Start the command as a background job and return at once with its job id, log file and process group id. You get a note when it finishes.",
      },
    },
    required: ["command", "description"],
  },
};

const BashInput = z.object({
  command: z.string().min(1),
  description: z.string(),
  timeout_s: z.number().positive().optional(),
  run_in_background: z.boolean().optional(),
});

export interface Meter {
  turn: number;
  contextTokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  /** This session plus its sub-agents. */
  costUsd: number | null;
  /** The sub-agents' part of costUsd. */
  subagentCostUsd: number;
  elapsedMs: number;
  model: string;
  /** Reasoning effort the model is sent; null when its provider takes none. */
  effort: string | null;
}

export type AgentEvent =
  | { type: "turn_start" }
  | { type: "model_call"; step: number }
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | { type: "text_done"; text: string }
  | { type: "tool_start"; id: string; description: string; command: string }
  | { type: "tool_output"; id: string; chunk: string }
  | { type: "tool_end"; id: string; description: string; command: string; result: BashResult }
  | { type: "context_edit"; note: string }
  | { type: "job"; state: "started" | "finished"; job: Job }
  | { type: "meter"; meter: Meter }
  | { type: "retry"; attempt: number; error: string }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string }
  /** An image went to the model: named in the user's prompt, or looked at by the model through $FREEHOLD_VIEW. */
  | { type: "image"; path: string; bytes: number; by: "user" | "model" }
  /** The first model call is waiting for MCP servers that are still starting. */
  | { type: "mcp_wait"; servers: string[] }
  | { type: "turn_end"; reason: "done" | "aborted" | "error" | "refusal" | "limit" | "blocked"; error?: string };

/** What the harness offers beyond the shell. Shared across sessions in one process. */
export interface Extensions {
  mcp?: McpManager;
  hooks?: Hooks;
  /** Agent definition this session runs as (from --agent). */
  definition?: AgentDefinition;
  /** What was started and why (definition + flags), for /status. */
  plan?: ExtensionPlan;
}

/** Starts the text block that names an attached image, just before the image. */
export const IMAGE_LABEL = "[image:";

/** A Stop hook may send the model back to work this many times per turn. */
const MAX_STOP_CONTINUES = 8;

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

/** What the model is told when a background job ends. */
export function jobNote(job: Job): string {
  const ran = formatDuration((job.end ?? Date.now()) - job.start);
  const status = job.signal ? `${job.killed ? "killed" : "terminated"} by ${job.signal}` : `exit code ${job.exitCode}`;
  const title = job.description ? `${job.description}: ` : "";
  const tail = logTail(job.logPath, 10);
  return `[harness] Background job ${job.id} (${title}${job.command.length > 120 ? `${job.command.slice(0, 120)}...` : job.command}) finished: ${status} after ${ran}. Log: ${job.logPath}${tail ? `\nLast lines:\n${tail}` : " (empty)"}`;
}

export function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`;
}

export function meterText(m: Meter): string {
  const cachedPct = m.inputTokens > 0 ? Math.round((m.cachedTokens / m.inputTokens) * 100) : 0;
  const sub = m.subagentCostUsd > 0 ? ` (sub-agents $${m.subagentCostUsd.toFixed(4)})` : "";
  const cost = m.costUsd === null ? "cost unknown" : `cost $${m.costUsd.toFixed(4)}${sub}`;
  return `<meter>turn ${m.turn} · model ${m.model} · effort ${m.effort ?? "n/a"} · context ${formatTokens(m.contextTokens)} tokens · session ${formatTokens(m.inputTokens)} in (${cachedPct}% cached) / ${formatTokens(m.outputTokens)} out · ${cost} · elapsed ${formatDuration(m.elapsedMs)}</meter>`;
}

function contentOf(m: MessageParam): ContentParam[] {
  return typeof m.content === "string" ? [{ type: "text", text: m.content }] : [...m.content];
}

/**
 * Make a transcript the API will accept after the model (or a person) edited
 * it: every tool_use answered by a tool_result in the next message, no
 * dangling results, no empty messages.
 */
export function repairTranscript(input: MessageParam[], keepTrailingToolUse = false): MessageParam[] {
  const out: MessageParam[] = [];
  for (let i = 0; i < input.length; i++) {
    const msg = input[i];
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    let content = contentOf(msg);
    if (msg.role === "user") {
      const prev = out[out.length - 1];
      const ids = new Set(
        prev?.role === "assistant"
          ? contentOf(prev).flatMap((b) => (b.type === "tool_use" ? [b.id] : []))
          : [],
      );
      content = content.filter((b) => b.type !== "tool_result" || ids.has(b.tool_use_id));
    }
    if (content.length === 0) continue;
    out.push({ role: msg.role, content });
    if (msg.role === "assistant") {
      const uses = content.flatMap((b) => (b.type === "tool_use" ? [b.id] : []));
      if (uses.length === 0) continue;
      const next = input[i + 1];
      if (!next && keepTrailingToolUse) continue;
      const nextContent = next?.role === "user" ? contentOf(next) : [];
      const answered = new Set(nextContent.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])));
      const missing = uses.filter((id) => !answered.has(id));
      if (missing.length > 0) {
        const fill: ContentParam[] = missing.map((id) => ({
          type: "tool_result",
          tool_use_id: id,
          content: "[result removed from transcript]",
          is_error: true,
        }));
        if (next?.role === "user") {
          input = [...input];
          input[i + 1] = { role: "user", content: [...fill, ...nextContent] };
        } else {
          out.push({ role: "user", content: fill });
        }
      }
    }
  }
  return out;
}

/**
 * The Messages API rejects a tool result marked as an error unless it is all
 * text, and a failed command can carry images. Such a result is sent without
 * the flag and with a leading "[error]" line, so the model still gets both.
 */
export function apiMessages(messages: MessageParam[]): MessageParam[] {
  const fix = (b: ContentParam): ContentParam => {
    if (b.type !== "tool_result" || b.is_error !== true || !Array.isArray(b.content)) return b;
    if (b.content.every((c) => c.type === "text")) return b;
    const { is_error: _, ...rest } = b;
    return { ...rest, content: [{ type: "text", text: "[error]" }, ...b.content] };
  };
  return messages.map((m) => {
    if (typeof m.content === "string") return m;
    const content = m.content.map(fix);
    return content.some((b, i) => b !== (m.content as ContentParam[])[i]) ? { ...m, content } : m;
  });
}

function stripThinking(messages: MessageParam[]): MessageParam[] {
  return messages
    .map((m) => ({
      role: m.role,
      content: contentOf(m).filter((b) => b.type !== "thinking" && b.type !== "redacted_thinking"),
    }))
    .filter((m) => m.content.length > 0);
}

export class Agent {
  readonly paths;
  messages: MessageParam[] = [];
  private lastWritten = "";
  private listeners = new Set<(e: AgentEvent) => void>();
  /** Messages waiting for the next step: the text as sent, and the content it becomes. */
  private queue: { text: string; content: ContentParam[] }[] = [];
  private abort: AbortController | null = null;
  private turnStart = 0;
  usage = { input: 0, cached: 0, output: 0, cost: 0, costKnown: true, context: 0 };
  running = false;
  /**
   * Headless runs end when the turn does, which kills any background jobs.
   * If the model stops with jobs still running, it is told so once and may
   * wait for them, kill them, or finish anyway.
   */
  headless = false;
  /** Background jobs: started with run_in_background or moved there with Ctrl-B. */
  readonly jobs: JobManager;
  /** Notes about finished jobs, delivered with the next tool result or message. */
  private jobNotes: string[] = [];
  /** Detaches the foreground bash command while one is running. */
  private foreground: { detach: () => DetachedRun | null; command: string; description: string; job?: Job } | null = null;
  readonly mcp: McpManager | undefined;
  readonly hooks: Hooks;

  constructor(
    public meta: SessionMeta,
    public config: Config,
    private client: ModelClient,
    ext: Extensions = {},
  ) {
    this.mcp = ext.mcp;
    this.hooks = ext.hooks ?? new Hooks(config.hooks);
    this.definition = ext.definition;
    if (this.definition && !meta.agent) meta.agent = this.definition.name;
    this.paths = sessionPaths(meta.id);
    this.jobs = new JobManager(path.join(this.paths.dir, "jobs"), (job, state) => {
      if (state === "finished") this.jobNotes.push(jobNote(job));
      this.emit({ type: "job", state, job });
    });
    this.load();
    this.usage.cost = meta.costUsd;
  }

  on(fn: (e: AgentEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(e: AgentEvent): void {
    for (const fn of this.listeners) fn(e);
    if (e.type !== "text_delta" && e.type !== "thinking_delta" && e.type !== "tool_output") {
      try {
        fs.appendFileSync(this.paths.journal, JSON.stringify({ t: Date.now(), ...e }) + "\n");
      } catch {
        // journal is best effort
      }
    }
  }

  // ---- transcript -------------------------------------------------------

  private load(): void {
    try {
      const raw = fs.readFileSync(this.paths.transcript, "utf8");
      this.messages = repairTranscript(JSON.parse(raw));
      this.lastWritten = raw;
    } catch {
      this.messages = [];
    }
  }

  save(): void {
    const raw = JSON.stringify(this.messages, null, 1) + "\n";
    fs.writeFileSync(this.paths.transcript, raw);
    this.lastWritten = raw;
  }

  /**
   * Adopt edits made to transcript.json since we last wrote it. Returns a note
   * for the model when an edit had to be rejected.
   */
  syncFromDisk(): string | null {
    let raw: string;
    try {
      raw = fs.readFileSync(this.paths.transcript, "utf8");
    } catch {
      return null;
    }
    if (raw === this.lastWritten) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) throw new Error("not an array");
    } catch (err) {
      this.emit({ type: "notice", level: "warn", text: `transcript.json edit rejected: ${(err as Error).message}` });
      this.save();
      return `[harness] Your edit to transcript.json was not valid (${(err as Error).message}); the previous transcript was restored.`;
    }
    const before = this.messages.length;
    // Thinking blocks are bound to the exact history that produced them, so
    // after any edit they are dropped rather than replayed.
    this.messages = stripThinking(repairTranscript(parsed as MessageParam[], this.running));
    this.save();
    this.emit({ type: "context_edit", note: `${before} → ${this.messages.length} messages` });
    return null;
  }

  /** Append user content, merging into a trailing user message. */
  private pushUser(content: ContentParam[]): void {
    if (content.length === 0) return;
    const last = this.messages[this.messages.length - 1];
    if (last?.role === "user") {
      last.content = [...contentOf(last), ...content];
    } else {
      this.messages.push({ role: "user", content });
    }
  }

  /** The user's message: the environment first in a new session, then `extra` context, then `body`. */
  private userContent(body: ContentParam[], extra: string[] = []): ContentParam[] {
    const blocks: ContentParam[] = [];
    if (this.messages.length === 0) blocks.push({ type: "text", text: environmentContext(this.meta.cwd, { agents: this.canSpawn }) });
    for (const e of extra) blocks.push({ type: "text", text: e });
    blocks.push(...body);
    return blocks;
  }

  // ---- hooks ------------------------------------------------------------

  private async hook(event: HookEvent, fields: Record<string, unknown>, opts: { tool?: string; signal?: AbortSignal } = {}): Promise<HookOutcome | null> {
    if (!this.hooks.has(event)) return null;
    const payload: HookPayload = {
      hook_event_name: event,
      session_id: this.meta.id,
      transcript_path: this.paths.transcript,
      cwd: this.meta.cwd,
      ...fields,
    };
    const out = await this.hooks.run(event, payload, opts);
    for (const w of out.warnings) this.emit({ type: "notice", level: "warn", text: w });
    return out;
  }

  /** Context the user shares with `!cmd` while idle or working. */
  shareContext(text: string): void {
    if (this.running) {
      this.queue.push({ text, content: [{ type: "text", text }] });
    } else {
      this.pushUser(this.userContent([{ type: "text", text }]));
      this.save();
    }
  }

  // ---- control ----------------------------------------------------------

  /**
   * Send now, or queue for the next step when a turn is running. Images named
   * in `attachFrom` (what the user typed; the text itself by default) go with it.
   */
  send(text: string, attachFrom: string = text): void {
    if (this.running) {
      this.queue.push({ text, content: [...this.attach(attachFrom), { type: "text", text }] });
      return;
    }
    void this.runTurn(text, { attachFrom });
  }

  /** Take back the most recent queued message (Up on empty input). */
  unqueue(): string | null {
    return this.queue.pop()?.text ?? null;
  }

  get queued(): readonly string[] {
    return this.queue.map((q) => q.text);
  }

  /** Image blocks for the images named in `text`, each labeled with its path; tells the user what was attached or skipped. */
  private attach(text: string): ContentParam[] {
    const found = findImages(text, this.meta.cwd);
    const { images, refused } = admit(found.images, this.imageLoad());
    for (const s of [...found.skipped, ...refused]) this.emit({ type: "notice", level: "warn", text: `image ${s.shown} not sent: it ${s.why}` });
    return this.imageBlocks(images, "user");
  }

  /** Images in the context and in queued messages, which count toward what one request can carry. */
  private imageLoad(): { count: number; data: number } {
    return imageLoad([...this.messages.flatMap(contentOf), ...this.queue.flatMap((q) => q.content)]);
  }

  /** Each image as a text block naming its path, then the image; tells the user. */
  private imageBlocks(images: FoundImage[], by: "user" | "model"): ContentParam[] {
    const blocks: ContentParam[] = [];
    for (const img of images) {
      this.emit({ type: "image", path: img.shown, bytes: img.bytes, by });
      blocks.push({ type: "text", text: `${IMAGE_LABEL} ${img.file} (${formatBytes(img.bytes)})]` });
      blocks.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
    }
    return blocks;
  }

  /** The images a command listed in its $FREEHOLD_VIEW file, as tool result content; removes the file. */
  private viewed(file: string): ContentParam[] {
    let list = "";
    try {
      list = fs.readFileSync(file, "utf8");
      fs.rmSync(file, { force: true });
    } catch {
      return [];
    }
    const found = listedImages(list, this.meta.cwd);
    const { images, refused } = admit(found.images, this.imageLoad());
    const why = (s: SkippedImage): ContentParam => ({ type: "text", text: `[image ${s.shown} not shown: it ${s.why}]` });
    return [...this.imageBlocks(images, "model"), ...[...found.skipped, ...refused].map(why)];
  }

  stop(): void {
    this.abort?.abort();
  }

  private skipWait: (() => void) | null = null;

  /** Whether the turn is waiting for MCP servers before its first model call. */
  get waitingForMcp(): boolean {
    return this.skipWait !== null;
  }

  /**
   * Stop waiting for MCP servers and send the message without the ones still
   * starting (they are left out of the session). False when not waiting.
   */
  skipMcpWait(): boolean {
    if (!this.skipWait) return false;
    this.skipWait();
    return true;
  }

  /**
   * The tool list is fixed at the first model call (so the prompt cache stays
   * warm), so that call waits for servers still connecting in the background.
   * Stopping the turn while waiting leaves the list unfixed for the next turn.
   */
  private async settleMcp(signal: AbortSignal): Promise<void> {
    const mcp = this.mcp!;
    const pending = mcp.pending;
    if (pending.length > 0) {
      this.emit({ type: "mcp_wait", servers: pending.map((s) => s.name) });
      await new Promise<void>((resolve) => {
        this.skipWait = resolve;
        void mcp.settled().then(resolve);
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), { once: true });
      });
      this.skipWait = null;
      if (signal.aborted) return;
    }
    const skipped = mcp.freeze();
    if (skipped.length > 0) {
      const names = skipped.map((s) => s.name).join(", ");
      this.emit({ type: "notice", level: "warn", text: `MCP: skipped ${names} (still starting); left out of this session` });
    }
  }

  /**
   * Move the running foreground bash command to the background (Ctrl-B). Its
   * tool call returns at once with the same result a background start gives.
   * Returns the new job, or null when no bash command is running.
   */
  background(): Job | null {
    const fg = this.foreground;
    if (!fg || fg.job) return null;
    const run = fg.detach();
    if (!run) return null;
    fg.job = this.jobs.adopt(run.child, run.output, { command: fg.command, description: fg.description, start: run.start });
    return fg.job;
  }

  /** Whether a bash command is running in the foreground (so Ctrl-B applies). */
  get foregroundRunning(): boolean {
    return !!this.foreground && !this.foreground.job;
  }

  /** Notes about jobs that finished since the model last heard. */
  private takeJobNotes(): string[] {
    return this.jobNotes.splice(0);
  }

  /** End the session's jobs (quit, /new, end of a headless run). Returns those that were running. */
  killJobs(): Job[] {
    this.jobNotes = [];
    return this.jobs.killAll();
  }

  readonly definition?: AgentDefinition;

  get depth(): number {
    return this.meta.depth ?? 0;
  }

  /** Whether this session may start sub-agents of its own. */
  get canSpawn(): boolean {
    return this.depth < this.config.max_agent_depth;
  }

  /** Own spend plus every sub-agent's (as they last reported it). */
  totalCost(): number {
    return this.usage.cost + childCost(this.meta.id);
  }

  /**
   * Budgets of the sessions above this one (a sub-agent's, from its
   * environment). Each covers that session's whole tree and is checked before
   * every step, alongside this session's own max_cost_usd.
   */
  ancestorBudgets: Budget[] = [];

  /** Environment for commands this session runs, so a `freehold -p` among them is its sub-agent. */
  commandEnv(): Record<string, string> {
    const max = this.config.max_cost_usd;
    const own = max === null ? [] : [{ session: this.meta.id, limitUsd: max }];
    // $FREEHOLD_VIEW is only for the model's foreground commands; don't pass on a parent session's.
    return { ...childEnv(this.meta.id, this.depth, [...this.ancestorBudgets, ...own]), FREEHOLD_VIEW: "" };
  }

  /** Why the next model call must not happen, if a budget is used up. */
  budgetStop(): string | null {
    const max = this.config.max_cost_usd;
    if (max !== null && this.totalCost() >= max) return `max_cost_usd ($${max}) reached`;
    const b = exhausted(this.ancestorBudgets);
    if (b) return `the ${b.session === this.meta.parent ? "parent" : "ancestor"} session's max_cost_usd ($${b.limitUsd}) is used up (session ${b.session})`;
    return null;
  }

  private reportUp(done = false): void {
    if (!this.meta.parent) return;
    reportToParent(this.meta.parent, this.meta.id, { ownUsd: this.usage.cost, agent: this.meta.agent, done });
  }

  meter(): Meter {
    const sub = childCost(this.meta.id);
    return {
      turn: this.meta.turns ?? 0,
      contextTokens: this.usage.context,
      inputTokens: this.usage.input,
      cachedTokens: this.usage.cached,
      outputTokens: this.usage.output,
      costUsd: this.usage.costKnown ? this.usage.cost + sub : null,
      subagentCostUsd: sub,
      elapsedMs: this.meta.elapsedMs + (this.running ? Date.now() - this.turnStart : 0),
      model: this.config.model,
      effort: this.effectiveEffort(),
    };
  }

  /** The effort actually sent with requests for the current model. */
  private effectiveEffort(): string | null {
    const effort = this.config.reasoning_effort;
    try {
      const hit = splitModel(this.config.model, allProviders(this.config.providers));
      return hit ? providerEffort(hit.provider, effort) : effort;
    } catch {
      return effort;
    }
  }

  private account(msg: B): void {
    const u = msg.usage as UsageLike;
    const read = u.cache_read_input_tokens ?? 0;
    const write = u.cache_creation_input_tokens ?? 0;
    this.usage.input += u.input_tokens + read + write;
    this.usage.cached += read;
    this.usage.output += u.output_tokens;
    this.usage.context = u.input_tokens + read + write + u.output_tokens;
    const c = costOf(msg.model, u, this.config.providers);
    if (c === null) this.usage.costKnown = false;
    else this.usage.cost += c;
    this.meta.costUsd = this.usage.cost;
    this.meta.turns = (this.meta.turns ?? 0) + 1;
    // Sub-agents check this session's budget against the spend on disk.
    saveMeta(this.meta);
    this.reportUp();
  }

  // ---- the loop ---------------------------------------------------------

  /**
   * Run a turn for `text`. Images named in `attachFrom` (the text by default)
   * are attached, unless `content` gives the message ready-made.
   */
  async runTurn(text: string, opts: { attachFrom?: string; content?: ContentParam[] } = {}): Promise<AgentEvent & { type: "turn_end" }> {
    this.running = true;
    this.turnStart = Date.now();
    this.abort = new AbortController();
    const signal = this.abort.signal;
    if (!this.meta.title) this.meta.title = text.replace(/\s+/g, " ").slice(0, 60);
    this.emit({ type: "turn_start" });
    this.syncFromDisk();

    let end: AgentEvent & { type: "turn_end" } = { type: "turn_end", reason: "done" };
    let stopContinues = 0;
    let jobsNudged = false;
    try {
      const extra: string[] = [];
      if (this.messages.length === 0) {
        const start = await this.hook("SessionStart", { source: "startup" }, { signal });
        if (start?.context) extra.push(`<hook event="SessionStart">\n${start.context}\n</hook>`);
      }
      const submit = await this.hook("UserPromptSubmit", { prompt: text }, { signal });
      if (submit?.blocked) {
        this.emit({ type: "notice", level: "warn", text: `prompt blocked by a UserPromptSubmit hook: ${submit.reason}` });
        end = { type: "turn_end", reason: "blocked", error: submit.reason };
        return this.finishTurn(end);
      }
      if (submit?.context) extra.push(`<hook event="UserPromptSubmit">\n${submit.context}\n</hook>`);
      extra.push(...this.takeJobNotes());
      const body = opts.content ?? [...this.attach(opts.attachFrom ?? text), { type: "text" as const, text }];
      this.pushUser(this.userContent(body, extra));
      this.save();

      for (let step = 0; ; step++) {
        if (this.mcp && !this.mcp.frozen) await this.settleMcp(signal);
        if (signal.aborted) {
          end = { type: "turn_end", reason: "aborted" };
          break;
        }
        if (this.config.max_turns !== null && step >= this.config.max_turns) {
          this.emit({ type: "notice", level: "warn", text: `stopped: max_turns (${this.config.max_turns}) reached` });
          end = { type: "turn_end", reason: "limit" };
          break;
        }
        const over = this.budgetStop();
        if (over) {
          this.emit({ type: "notice", level: "warn", text: `stopped: ${over}` });
          end = { type: "turn_end", reason: "limit" };
          break;
        }

        this.emit({ type: "model_call", step });
        const msg = await this.callModel(signal);
        if (!msg) {
          end = { type: "turn_end", reason: "aborted" };
          break;
        }
        this.account(msg);
        this.messages.push({ role: "assistant", content: msg.content as ContentParam[] });
        this.save();

        if (msg.stop_reason === "refusal") {
          const why = msg.stop_details?.explanation ?? msg.stop_details?.category ?? "no details";
          this.emit({ type: "notice", level: "error", text: `The model declined this request (${why}).` });
          end = { type: "turn_end", reason: "refusal" };
          break;
        }

        const uses = msg.content.filter((b): b is Anthropic.Beta.Messages.BetaToolUseBlock => b.type === "tool_use");
        if (uses.length === 0) {
          this.emit({ type: "meter", meter: this.meter() });
          const pending = this.queue.splice(0);
          if (pending.length > 0 && !signal.aborted) {
            this.pushUser([...this.takeJobNotes().map((t) => ({ type: "text" as const, text: t })), ...pending.flatMap((p) => p.content)]);
            this.save();
            continue;
          }
          if (!signal.aborted && stopContinues < MAX_STOP_CONTINUES) {
            const stop = await this.hook("Stop", { stop_hook_active: stopContinues > 0 }, { signal });
            if (stop?.blocked && !signal.aborted) {
              stopContinues++;
              this.emit({ type: "notice", level: "info", text: `Stop hook: ${stop.reason}` });
              this.pushUser([{ type: "text", text: `[hook] A Stop hook asked you to continue:\n${stop.reason}` }]);
              this.save();
              continue;
            }
          } else if (stopContinues >= MAX_STOP_CONTINUES) {
            this.emit({ type: "notice", level: "warn", text: `Stop hook ignored after ${MAX_STOP_CONTINUES} continuations` });
          }
          const running = this.headless && !jobsNudged && !signal.aborted ? this.jobs.running() : [];
          if (running.length > 0) {
            jobsNudged = true;
            const list = running.map((j) => `${j.id} (${j.description || j.command}; pgid ${j.pid}; log ${j.logPath})`).join(", ");
            this.emit({ type: "notice", level: "info", text: `${running.length} background job${running.length === 1 ? "" : "s"} still running; asking the model before ending` });
            this.pushUser([
              ...this.takeJobNotes().map((t) => ({ type: "text" as const, text: t })),
              {
                type: "text",
                text: `[harness] This is a headless run: it ends when you stop, and background jobs still running then are killed. Running: ${list}. If you need their results, wait for them (e.g. poll the log or \`while kill -0 -PGID 2>/dev/null; do sleep 2; done\` with a suitable timeout_s), then reply. Otherwise reply now.`,
              },
            ]);
            this.save();
            continue;
          }
          break;
        }

        const results: ToolResult[] = [];
        for (const use of uses) {
          results.push(await this.runTool(use, msg.stop_reason === "max_tokens", signal));
        }

        const editNote = this.syncFromDisk();
        const tail: ContentParam[] = [];
        const last = this.messages[this.messages.length - 1];
        const stillPending =
          last?.role === "assistant" &&
          contentOf(last).some((b) => b.type === "tool_use" && b.id === uses[0]!.id);
        if (stillPending) {
          tail.push(...results);
        } else {
          tail.push({
            type: "text",
            text: "[harness] The tool call(s) you just made are no longer in the transcript, so their results were discarded.",
          });
        }
        if (editNote) tail.push({ type: "text", text: editNote });
        for (const n of this.takeJobNotes()) tail.push({ type: "text", text: n });
        for (const q of this.queue.splice(0)) tail.push(...q.content);
        const meter = this.meter();
        tail.push({ type: "text", text: meterText(meter) });
        this.pushUser(tail);
        this.save();
        this.emit({ type: "meter", meter });
        if (signal.aborted) {
          end = { type: "turn_end", reason: "aborted" };
          break;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emit({ type: "notice", level: "error", text: message });
      end = { type: "turn_end", reason: "error", error: message };
    }
    return this.finishTurn(end);
  }

  private finishTurn(end: AgentEvent & { type: "turn_end" }): AgentEvent & { type: "turn_end" } {
    this.meta.elapsedMs += Date.now() - this.turnStart;
    this.running = false;
    this.abort = null;
    saveMeta(this.meta);
    this.reportUp(true);
    this.emit(end);
    // A message queued after the final step starts the next turn.
    const next = this.queue.splice(0);
    if (next.length > 0 && end.reason === "done") {
      void this.runTurn(next.map((q) => q.text).join("\n\n"), { content: next.flatMap((q) => q.content) });
    }
    return end;
  }

  private params(): CreateParams {
    const p: CreateParams = {
      model: this.config.model,
      max_tokens: this.config.max_tokens,
      system: systemPrompt(this.paths.transcript, {
        mcpServers: this.mcp?.status.filter((s) => s.state === "connected" && !s.excluded).map((s) => s.name) ?? [],
        hooks: this.hooks.any,
        definition: this.definition,
        depth: this.depth,
        maxDepth: this.config.max_agent_depth,
        subagent: !!this.meta.parent,
      }),
      tools: [BASH_TOOL, ...(this.mcp?.tools() ?? [])],
      messages: apiMessages(this.messages) as Anthropic.Beta.Messages.BetaMessageParam[],
      thinking: { type: "adaptive", display: this.config.show_thinking ? "summarized" : "omitted" },
      output_config: { effort: this.config.reasoning_effort },
      cache_control: { type: "ephemeral" },
    };
    if (this.config.fallbacks) {
      p.betas = ["server-side-fallback-2026-07-01"];
      p.fallbacks = "default";
    }
    return p;
  }

  /** Stream one model response. Returns null when the user stopped it. */
  private async callModel(signal: AbortSignal): Promise<B | null> {
    for (let attempt = 0; ; attempt++) {
      let partial = "";
      try {
        const stream = this.client.stream(this.params(), { signal });
        for await (const ev of stream) {
          if (ev.type === "content_block_delta") {
            if (ev.delta.type === "text_delta") {
              partial += ev.delta.text;
              this.emit({ type: "text_delta", text: ev.delta.text });
            } else if (ev.delta.type === "thinking_delta") {
              this.emit({ type: "thinking_delta", text: ev.delta.thinking });
            }
          } else if (ev.type === "content_block_stop" && partial) {
            this.emit({ type: "text_done", text: partial });
            partial = "";
          }
        }
        const msg = await stream.finalMessage();
        if (partial) this.emit({ type: "text_done", text: partial });
        return msg;
      } catch (err) {
        if (signal.aborted || err instanceof Anthropic.APIUserAbortError) {
          // Keep the partial text the model wrote before it was stopped.
          if (partial) {
            this.emit({ type: "text_done", text: partial });
            this.messages.push({ role: "assistant", content: [{ type: "text", text: partial }] });
            this.save();
          }
          return null;
        }
        // Typed API errors were already retried by the SDK, and an unknown
        // provider never resolves; a dropped connection or an unparseable
        // streamed tool input is re-issued here.
        if (err instanceof Anthropic.APIError || err instanceof UnknownProviderError || attempt >= 2) throw err;
        if (partial) this.emit({ type: "text_done", text: partial });
        this.emit({ type: "retry", attempt: attempt + 1, error: String(err) });
        await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
      }
    }
  }

  private async runTool(
    use: Anthropic.Beta.Messages.BetaToolUseBlock,
    truncated: boolean,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    const err = (content: string): ToolResult => ({ type: "tool_result", tool_use_id: use.id, content, is_error: true });
    const isMcp = this.mcp?.owns(use.name) ?? false;
    if (use.name !== "bash" && !isMcp) {
      const names = ["bash", ...(this.mcp?.tools().map((t) => t.name) ?? [])];
      return err(`Unknown tool "${use.name}". Available tools: ${names.join(", ")}.`);
    }
    if (truncated) return err("Your response hit max_tokens while writing this call, so it was not run. Send a shorter command.");
    let bashInput: z.infer<typeof BashInput> | null = null;
    if (!isMcp) {
      const parsed = BashInput.safeParse(use.input);
      if (!parsed.success) {
        return err(`Invalid bash input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
      }
      bashInput = parsed.data;
    }
    if (signal.aborted) return err("[not run: the user stopped the turn]");

    const pre = await this.hook("PreToolUse", { tool_name: use.name, tool_input: use.input, tool_use_id: use.id }, { tool: use.name, signal });
    if (signal.aborted) return err("[not run: the user stopped the turn]");
    if (pre?.blocked) {
      this.emit({ type: "notice", level: "warn", text: `PreToolUse hook blocked ${use.name}: ${pre.reason}` });
      return err(`[hook] A PreToolUse hook blocked this call, so it was not run:\n${pre.reason}`);
    }

    let result: ToolResult;
    let response: { output: string; exit_code: number | null; is_error: boolean };
    if (bashInput) {
      result = await this.runBashTool(use.id, bashInput, signal);
      const r = this.lastBash!;
      response = { output: r.output, exit_code: r.exitCode, is_error: result.is_error === true };
    } else {
      result = await this.runMcpTool(use, signal);
      response = { output: this.lastMcpText, exit_code: null, is_error: result.is_error === true };
    }

    if (!signal.aborted) {
      const post = await this.hook("PostToolUse", { tool_name: use.name, tool_input: use.input, tool_use_id: use.id, tool_response: response }, { tool: use.name, signal });
      const note = post?.blocked ? post.reason : post?.context;
      if (note) {
        if (post?.blocked) this.emit({ type: "notice", level: "warn", text: `PostToolUse hook on ${use.name}: ${note}` });
        const tag = `[hook] PostToolUse${post?.blocked ? " feedback" : ""}:\n${note}`;
        const content = typeof result.content === "string" || result.content === undefined ? [{ type: "text" as const, text: result.content ?? "" }] : result.content;
        result = { ...result, content: [...content, { type: "text", text: tag }] };
      }
    }
    return result;
  }

  private lastBash: BashResult | null = null;
  private lastMcpText = "";

  private async runBashTool(id: string, input: z.infer<typeof BashInput>, signal: AbortSignal): Promise<ToolResult> {
    const { command, description, timeout_s } = input;
    this.emit({ type: "tool_start", id, description, command });
    if (input.run_in_background) {
      let job: Job;
      try {
        job = this.jobs.start(command, { cwd: this.meta.cwd, description, env: this.commandEnv() });
      } catch (e) {
        const result: BashResult = { exitCode: 127, output: String((e as Error).message), timedOut: false, aborted: false, durationMs: 0 };
        this.lastBash = result;
        this.emit({ type: "tool_end", id, description, command, result });
        return { type: "tool_result", tool_use_id: id, content: result.output, is_error: true };
      }
      return this.backgroundResult(id, description, command, job, 0);
    }
    const fg: NonNullable<typeof this.foreground> = { detach: () => null, command, description };
    this.foreground = fg;
    const viewFile = path.join(os.tmpdir(), `freehold-view-${process.pid}-${id.replace(/[^\w-]/g, "_")}`);
    let result: BashResult;
    try {
      result = await runBash(command, {
        cwd: this.meta.cwd,
        timeoutS: timeout_s ?? this.config.bash_timeout_s,
        signal,
        env: { ...this.commandEnv(), FREEHOLD_VIEW: viewFile },
        onOutput: (chunk) => this.emit({ type: "tool_output", id, chunk }),
        onStart: (detach) => (fg.detach = detach),
      });
    } finally {
      this.foreground = null;
    }
    if (result.backgrounded && fg.job) return this.backgroundResult(id, description, command, fg.job, result.durationMs);
    this.lastBash = result;
    this.emit({ type: "tool_end", id, description, command, result });
    const images = this.viewed(viewFile);
    let status = `exit code ${result.exitCode}`;
    if (result.timedOut) status = `killed after ${timeout_s ?? this.config.bash_timeout_s}s timeout`;
    if (result.aborted) status = "interrupted by the user";
    const body = truncateOutput(result.output, this.config.tool_output_max_chars);
    const text = `${body}${body.endsWith("\n") || !body ? "" : "\n"}[${status}, ${formatDuration(result.durationMs)}]`;
    return {
      type: "tool_result",
      tool_use_id: id,
      content: images.length ? [{ type: "text", text }, ...(images as ToolResultContent[])] : text,
      is_error: result.exitCode !== 0 || result.timedOut || result.aborted,
    };
  }

  private backgroundResult(id: string, description: string, command: string, job: Job, durationMs: number): ToolResult {
    const moved = job.origin === "moved" ? `The user moved this command to the background after ${formatDuration(durationMs)}. ` : "";
    const content = `${moved}Running in the background as job ${job.id} (pid ${job.pid}, process group ${job.pid}).
Output (stdout+stderr) goes to ${job.logPath}
Check on it: tail -n 50 ${job.logPath}
Stop it: kill -TERM -${job.pid} (the minus sign targets the whole process group)
You will get a note with its exit code and last lines when it finishes.`;
    const result: BashResult = { exitCode: null, output: content, timedOut: false, aborted: false, durationMs, backgrounded: true, jobId: job.id };
    this.lastBash = result;
    this.emit({ type: "tool_end", id, description, command, result });
    return { type: "tool_result", tool_use_id: id, content };
  }

  private async runMcpTool(use: Anthropic.Beta.Messages.BetaToolUseBlock, signal: AbortSignal): Promise<ToolResult> {
    const who = this.mcp!.describe(use.name)!;
    const description = `${who.server} · ${who.tool}`;
    const command = JSON.stringify(use.input ?? {});
    this.emit({ type: "tool_start", id: use.id, description, command });
    const start = Date.now();
    const timeoutS = this.config.bash_timeout_s;
    let content: ToolResult["content"];
    let isError = false;
    let timedOut = false;
    let text: string;
    try {
      const r = await this.mcp!.call(use.name, use.input, { signal, timeoutMs: timeoutS * 1000 });
      const max = this.config.tool_output_max_chars;
      content = r.content.map((b) => (b.type === "text" ? { ...b, text: truncateOutput(b.text, max) } : b));
      isError = r.isError;
      text = r.text;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      timedOut = /timed? ?out/i.test(msg) && !signal.aborted;
      isError = true;
      text = signal.aborted ? "interrupted by the user" : `MCP error: ${msg}`;
      content = text;
    }
    this.lastMcpText = text;
    const result: BashResult = {
      exitCode: isError ? 1 : 0,
      output: text,
      timedOut,
      aborted: signal.aborted,
      durationMs: Date.now() - start,
    };
    this.emit({ type: "tool_end", id: use.id, description, command, result });
    return { type: "tool_result", tool_use_id: use.id, content, is_error: isError };
  }
}
