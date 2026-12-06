import fs from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import type { Config } from "./config.js";
import { runBash, truncateOutput, type BashResult } from "./bash.js";
import { costOf, type UsageLike } from "./pricing.js";
import { systemPrompt } from "./prompt.js";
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
type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type StreamEvent = Anthropic.Beta.Messages.BetaRawMessageStreamEvent;

/** The slice of the SDK the agent needs; tests pass a fake. */
export interface ModelClient {
  stream(
    params: CreateParams,
    opts: { signal: AbortSignal },
  ): AsyncIterable<StreamEvent> & { finalMessage(): Promise<B> };
}

export function sdkClient(): ModelClient {
  const client = new Anthropic({ maxRetries: 4 });
  return {
    stream: (params, opts) => client.beta.messages.stream(params, { signal: opts.signal }),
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
      timeout_s: { type: "number", description: "Timeout in seconds (default 120)." },
    },
    required: ["command", "description"],
  },
};

const BashInput = z.object({
  command: z.string().min(1),
  description: z.string(),
  timeout_s: z.number().positive().optional(),
});

export interface Meter {
  turn: number;
  contextTokens: number;
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  costUsd: number | null;
  elapsedMs: number;
  model: string;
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
  | { type: "meter"; meter: Meter }
  | { type: "retry"; attempt: number; error: string }
  | { type: "notice"; level: "info" | "warn" | "error"; text: string }
  | { type: "turn_end"; reason: "done" | "aborted" | "error" | "refusal" | "limit"; error?: string };

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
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
  const cost = m.costUsd === null ? "cost unknown" : `cost $${m.costUsd.toFixed(4)}`;
  return `<meter>turn ${m.turn} · context ${formatTokens(m.contextTokens)} tokens · session ${formatTokens(m.inputTokens)} in (${cachedPct}% cached) / ${formatTokens(m.outputTokens)} out · ${cost} · elapsed ${formatDuration(m.elapsedMs)}</meter>`;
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
  private queue: string[] = [];
  private abort: AbortController | null = null;
  private turnStart = 0;
  usage = { input: 0, cached: 0, output: 0, cost: 0, costKnown: true, context: 0 };
  running = false;

  constructor(
    public meta: SessionMeta,
    public config: Config,
    private client: ModelClient,
  ) {
    this.paths = sessionPaths(meta.id);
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

  private userText(text: string): ContentParam[] {
    const blocks: ContentParam[] = [];
    if (this.messages.length === 0) blocks.push({ type: "text", text: environmentContext(this.meta.cwd) });
    blocks.push({ type: "text", text });
    return blocks;
  }

  /** Context the user shares with `!cmd` while idle or working. */
  shareContext(text: string): void {
    if (this.running) {
      this.queue.push(text);
    } else {
      this.pushUser(this.userText(text));
      this.save();
    }
  }

  // ---- control ----------------------------------------------------------

  /** Send now, or queue for the next step when a turn is running. */
  send(text: string): void {
    if (this.running) {
      this.queue.push(text);
      return;
    }
    void this.runTurn(text);
  }

  /** Take back the most recent queued message (Up on empty input). */
  unqueue(): string | null {
    return this.queue.pop() ?? null;
  }

  get queued(): readonly string[] {
    return this.queue;
  }

  stop(): void {
    this.abort?.abort();
  }

  meter(): Meter {
    return {
      turn: this.meta.turns ?? 0,
      contextTokens: this.usage.context,
      inputTokens: this.usage.input,
      cachedTokens: this.usage.cached,
      outputTokens: this.usage.output,
      costUsd: this.usage.costKnown ? this.usage.cost : null,
      elapsedMs: this.meta.elapsedMs + (this.running ? Date.now() - this.turnStart : 0),
      model: this.config.model,
    };
  }

  private account(msg: B): void {
    const u = msg.usage as UsageLike;
    const read = u.cache_read_input_tokens ?? 0;
    const write = u.cache_creation_input_tokens ?? 0;
    this.usage.input += u.input_tokens + read + write;
    this.usage.cached += read;
    this.usage.output += u.output_tokens;
    this.usage.context = u.input_tokens + read + write + u.output_tokens;
    const c = costOf(msg.model, u);
    if (c === null) this.usage.costKnown = false;
    else this.usage.cost += c;
    this.meta.costUsd = this.usage.cost;
    this.meta.turns = (this.meta.turns ?? 0) + 1;
  }

  // ---- the loop ---------------------------------------------------------

  async runTurn(text: string): Promise<AgentEvent & { type: "turn_end" }> {
    this.running = true;
    this.turnStart = Date.now();
    this.abort = new AbortController();
    const signal = this.abort.signal;
    if (!this.meta.title) this.meta.title = text.replace(/\s+/g, " ").slice(0, 60);
    this.emit({ type: "turn_start" });
    this.syncFromDisk();
    this.pushUser(this.userText(text));
    this.save();

    let end: AgentEvent & { type: "turn_end" } = { type: "turn_end", reason: "done" };
    try {
      for (let step = 0; ; step++) {
        if (signal.aborted) {
          end = { type: "turn_end", reason: "aborted" };
          break;
        }
        if (this.config.max_turns !== null && step >= this.config.max_turns) {
          this.emit({ type: "notice", level: "warn", text: `stopped: max_turns (${this.config.max_turns}) reached` });
          end = { type: "turn_end", reason: "limit" };
          break;
        }
        if (this.config.max_cost_usd !== null && this.usage.cost >= this.config.max_cost_usd) {
          this.emit({ type: "notice", level: "warn", text: `stopped: max_cost_usd ($${this.config.max_cost_usd}) reached` });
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
            this.pushUser(pending.map((t) => ({ type: "text" as const, text: t })));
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
        for (const q of this.queue.splice(0)) tail.push({ type: "text", text: q });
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
    } finally {
      this.meta.elapsedMs += Date.now() - this.turnStart;
      this.running = false;
      this.abort = null;
      saveMeta(this.meta);
    }
    this.emit(end);
    // A message queued after the final step starts the next turn.
    const next = this.queue.splice(0);
    if (next.length > 0 && end.reason === "done") void this.runTurn(next.join("\n\n"));
    return end;
  }

  private params(): CreateParams {
    const p: CreateParams = {
      model: this.config.model,
      max_tokens: this.config.max_tokens,
      system: systemPrompt(this.paths.transcript),
      tools: [BASH_TOOL],
      messages: this.messages as Anthropic.Beta.Messages.BetaMessageParam[],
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
        // Typed API errors were already retried by the SDK; a dropped
        // connection or an unparseable streamed tool input is re-issued here.
        if (err instanceof Anthropic.APIError || attempt >= 2) throw err;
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
    if (use.name !== "bash") return err(`Unknown tool "${use.name}". The only tool is bash.`);
    if (truncated) return err("Your response hit max_tokens while writing this call, so it was not run. Send a shorter command.");
    const parsed = BashInput.safeParse(use.input);
    if (!parsed.success) {
      return err(`Invalid bash input: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    if (signal.aborted) return err("[not run: the user stopped the turn]");
    const { command, description, timeout_s } = parsed.data;
    this.emit({ type: "tool_start", id: use.id, description, command });
    const result = await runBash(command, {
      cwd: this.meta.cwd,
      timeoutS: timeout_s ?? this.config.bash_timeout_s,
      signal,
      onOutput: (chunk) => this.emit({ type: "tool_output", id: use.id, chunk }),
    });
    this.emit({ type: "tool_end", id: use.id, description, command, result });
    let status = `exit code ${result.exitCode}`;
    if (result.timedOut) status = `killed after ${timeout_s ?? this.config.bash_timeout_s}s timeout`;
    if (result.aborted) status = "interrupted by the user";
    const body = truncateOutput(result.output, this.config.tool_output_max_chars);
    return {
      type: "tool_result",
      tool_use_id: use.id,
      content: `${body}${body.endsWith("\n") || !body ? "" : "\n"}[${status}, ${formatDuration(result.durationMs)}]`,
      is_error: result.exitCode !== 0 || result.timedOut || result.aborted,
    };
  }
}
