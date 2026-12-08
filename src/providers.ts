// OpenAI-compatible model providers (OpenAI, Ollama, LM Studio, llama.cpp,
// vLLM, ...). The agent speaks the Anthropic Messages shape throughout; this
// module translates one request to Chat Completions and streams the reply
// back as Messages API events, so the rest of the harness doesn't change.
import Anthropic from "@anthropic-ai/sdk";
import { EFFORTS, type Effort } from "./config.js";

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type StreamEvent = Anthropic.Beta.Messages.BetaRawMessageStreamEvent;
type BetaMessage = Anthropic.Beta.Messages.BetaMessage;

/** One OpenAI-compatible endpoint, selected with a `NAME/model` model id. */
export interface ProviderConfig {
  /** Chat Completions base URL, e.g. http://localhost:11434/v1. */
  base_url: string;
  /** Environment variable holding the API key (sent as a Bearer token). */
  api_key_env?: string;
  /** API key itself; prefer api_key_env. */
  api_key?: string;
  /** Extra HTTP headers sent with every request. */
  headers?: Record<string, string>;
  /** Models offered in the /model picker, without the `NAME/` prefix. */
  models?: string[];
  /** USD per million tokens, for every model of this provider (unset: cost unknown). */
  price?: { input: number; output: number; cache_read?: number };
  /**
   * Send reasoning_effort (only models that accept it, e.g. OpenAI reasoning
   * models). `true` sends low, medium or high; a list names the levels the
   * model accepts.
   */
  reasoning_effort?: boolean | Effort[];
}

export const BUILTIN_PROVIDERS: Record<string, ProviderConfig> = {
  openai: { base_url: "https://api.openai.com/v1", api_key_env: "OPENAI_API_KEY" },
  ollama: { base_url: "http://localhost:11434/v1", price: { input: 0, output: 0 } },
  lmstudio: { base_url: "http://localhost:1234/v1", price: { input: 0, output: 0 } },
};

/** Built-ins merged with the user's `providers` (a user entry replaces a built-in field by field). */
export function allProviders(user: Record<string, Partial<ProviderConfig>> = {}): Record<string, ProviderConfig> {
  const out: Record<string, ProviderConfig> = { ...BUILTIN_PROVIDERS };
  for (const [name, p] of Object.entries(user)) out[name] = { ...out[name], ...p } as ProviderConfig;
  return out;
}

/** A `NAME/model` id whose NAME is neither built in nor configured. Retrying can't help. */
export class UnknownProviderError extends Error {
  constructor(name: string, id: string, providers: Record<string, ProviderConfig>) {
    super(`Unknown provider "${name}" in model "${id}". Known providers: ${Object.keys(providers).join(", ")}.`);
    this.name = "UnknownProviderError";
  }
}

/** `ollama/qwen3-coder` -> { provider, model: "qwen3-coder" }; null for Anthropic models. */
export function splitModel(
  id: string,
  providers: Record<string, ProviderConfig>,
): { name: string; provider: ProviderConfig; model: string } | null {
  const slash = id.indexOf("/");
  if (slash <= 0) return null;
  const name = id.slice(0, slash);
  const provider = providers[name];
  if (!provider) throw new UnknownProviderError(name, id, providers);
  return { name, provider, model: id.slice(slash + 1) };
}

/** Model ids for the picker: `NAME/model` for every listed model. */
export function providerModels(providers: Record<string, ProviderConfig>): string[] {
  return Object.entries(providers).flatMap(([name, p]) => (p.models ?? []).map((m) => `${name}/${m}`));
}

// ---- request translation ------------------------------------------------

type OAMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string | OAPart[] }
  | { role: "assistant"; content: string | null; tool_calls?: OAToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
type OAPart = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };
type OAToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

function imageUrl(b: any): string | null {
  const s = b?.source;
  if (s?.type === "base64") return `data:${s.media_type};base64,${s.data}`;
  if (s?.type === "url") return s.url;
  return null;
}

function blockText(b: any): string {
  if (b.type === "text") return b.text;
  if (b.type === "image") return "[image]";
  if (b.type === "document") return "[document]";
  return "";
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(blockText).filter(Boolean).join("\n");
}

export function toChatMessages(params: CreateParams): OAMessage[] {
  const out: OAMessage[] = [];
  const system = typeof params.system === "string" ? params.system : (params.system ?? []).map((b) => b.text).join("\n\n");
  if (system) out.push({ role: "system", content: system });
  for (const m of params.messages) {
    const blocks: any[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : (m.content ?? []);
    if (m.role === "assistant") {
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const calls: OAToolCall[] = blocks
        .filter((b) => b.type === "tool_use")
        .map((b) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      // Thinking blocks are Anthropic-only and dropped.
      if (!text && calls.length === 0) continue;
      out.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
      continue;
    }
    // Tool results must come straight after the assistant's tool calls.
    for (const b of blocks.filter((b) => b.type === "tool_result")) {
      const body = toolResultText(b.content);
      out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.is_error ? `[error] ${body}` : body });
    }
    const parts: OAPart[] = [];
    for (const b of blocks) {
      if (b.type === "tool_result") {
        // Images returned by tools can't go in a tool message; pass them as user content.
        for (const c of Array.isArray(b.content) ? b.content : []) {
          const url = c.type === "image" ? imageUrl(c) : null;
          if (url) parts.push({ type: "image_url", image_url: { url } });
        }
      } else if (b.type === "image" && imageUrl(b)) {
        parts.push({ type: "image_url", image_url: { url: imageUrl(b)! } });
      } else {
        const t = blockText(b);
        if (t) parts.push({ type: "text", text: t });
      }
    }
    if (parts.length === 0) continue;
    const textOnly = parts.every((p) => p.type === "text");
    out.push({ role: "user", content: textOnly ? parts.map((p) => (p as { text: string }).text).join("\n\n") : parts });
  }
  return out;
}

export function toChatRequest(params: CreateParams, model: string, provider: ProviderConfig): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: toChatMessages(params),
    stream: true,
    stream_options: { include_usage: true },
  };
  const tools = (params.tools ?? []).filter((t): t is Anthropic.Beta.Messages.BetaTool => "input_schema" in t);
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description ?? "", parameters: t.input_schema },
    }));
  }
  const effort = providerEffort(provider, params.output_config?.effort);
  if (effort) body.reasoning_effort = effort;
  return body;
}

/** The reasoning_effort an OpenAI-compatible provider is sent, or null if it gets none. */
export function providerEffort(provider: ProviderConfig, effort: string | null | undefined): string | null {
  const setting = provider.reasoning_effort;
  if (!setting || !effort) return null;
  const accepted = setting === true ? (["low", "medium", "high"] as Effort[]) : Array.isArray(setting) ? setting : [];
  const ranks = accepted.map((e) => EFFORTS.indexOf(e)).filter((r) => r >= 0).sort((a, b) => a - b);
  if (ranks.length === 0) return null;
  // The chosen level if accepted, else the highest accepted level below it, else the lowest accepted.
  const want = EFFORTS.indexOf(effort as Effort);
  const below = ranks.filter((r) => r <= want);
  return EFFORTS[below.length ? below[below.length - 1] : ranks[0]];
}

// ---- response translation -----------------------------------------------

const STOP: Record<string, BetaMessage["stop_reason"]> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  function_call: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

async function* sseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    buf += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, "");
      buf = buf.slice(nl + 1);
      if (line.startsWith("data:")) yield line.slice(5).trim();
    }
  }
  if (buf.startsWith("data:")) yield buf.slice(5).trim();
}

function apiError(status: number, text: string, headers: Headers): Error {
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const msg = parsed?.error?.message ?? parsed?.message ?? (text.slice(0, 500) || `HTTP ${status}`);
  return new Anthropic.APIError(status, parsed, `${status} ${msg}`, headers);
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((res, rej) => {
    const t = setTimeout(res, ms);
    signal.addEventListener("abort", () => (clearTimeout(t), rej(new Anthropic.APIUserAbortError())), { once: true });
  });

/** POST with the SDK's retry policy: 408/409/429/5xx and connection errors, up to `maxRetries` times. */
async function post(url: string, init: RequestInit, signal: AbortSignal, maxRetries: number): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal });
    } catch (err) {
      if (signal.aborted) throw new Anthropic.APIUserAbortError();
      if (attempt >= maxRetries) throw new Anthropic.APIConnectionError({ message: `${url}: ${(err as Error).message}`, cause: err as Error });
      await sleep(500 * 2 ** attempt, signal);
      continue;
    }
    if (res.ok) return res;
    const retryable = [408, 409, 429].includes(res.status) || res.status >= 500;
    const text = await res.text().catch(() => "");
    if (!retryable || attempt >= maxRetries) throw apiError(res.status, text, res.headers);
    const after = Number(res.headers.get("retry-after"));
    await sleep(after > 0 && after < 60 ? after * 1000 : 500 * 2 ** attempt, signal);
  }
}

export interface OpenAIStream extends AsyncIterable<StreamEvent> {
  finalMessage(): Promise<BetaMessage>;
}

/** Stream one Chat Completions call as Messages API events. `fullModel` is the `NAME/model` id. */
export function streamChat(
  params: CreateParams,
  opts: { signal: AbortSignal },
  fullModel: string,
  model: string,
  provider: ProviderConfig,
  maxRetries = 4,
): OpenAIStream {
  let final: BetaMessage | null = null;
  let failure: unknown = null;
  let done: () => void;
  const finished = new Promise<void>((r) => (done = r));

  async function* run(): AsyncGenerator<StreamEvent> {
    const key = provider.api_key ?? (provider.api_key_env ? process.env[provider.api_key_env] : undefined);
    if (provider.api_key_env && !key && provider.api_key === undefined) {
      throw new Anthropic.AuthenticationError(401, undefined, `${provider.api_key_env} is not set (needed for ${fullModel})`, new Headers());
    }
    const res = await post(
      provider.base_url.replace(/\/+$/, "") + "/chat/completions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...provider.headers,
        },
        body: JSON.stringify(toChatRequest(params, model, provider)),
      },
      opts.signal,
      maxRetries,
    );
    if (!res.body) throw new Error("empty response body");

    const id = `msg_${Date.now().toString(36)}`;
    const content: any[] = [];
    // Index of the open text block, and content index per streamed tool call.
    let textIndex = -1;
    const toolIndex = new Map<number, number>();
    const args = new Map<number, string>();
    let open = -1;
    let stop: string | null = null;
    let usage = { prompt: 0, completion: 0, cached: 0 };

    yield {
      type: "message_start",
      message: { id, type: "message", role: "assistant", model: fullModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } },
    } as unknown as StreamEvent;

    const close = function* (): Generator<StreamEvent> {
      if (open >= 0) yield { type: "content_block_stop", index: open } as StreamEvent;
      open = -1;
      textIndex = -1;
    };

    for await (const data of sseData(res.body)) {
      if (!data || data === "[DONE]") continue;
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new Anthropic.APIError(undefined, chunk, String(chunk.error.message ?? JSON.stringify(chunk.error)), undefined);
      if (chunk.usage) {
        usage = {
          prompt: chunk.usage.prompt_tokens ?? 0,
          completion: chunk.usage.completion_tokens ?? 0,
          cached: chunk.usage.prompt_tokens_details?.cached_tokens ?? 0,
        };
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (typeof reasoning === "string" && reasoning && params.thinking && "display" in params.thinking && params.thinking.display === "summarized") {
        yield { type: "content_block_delta", index: Math.max(open, 0), delta: { type: "thinking_delta", thinking: reasoning } } as StreamEvent;
      }
      if (typeof d.content === "string" && d.content) {
        if (textIndex < 0) {
          yield* close();
          textIndex = open = content.length;
          content.push({ type: "text", text: "" });
          yield { type: "content_block_start", index: open, content_block: { type: "text", text: "" } } as unknown as StreamEvent;
        }
        content[textIndex].text += d.content;
        yield { type: "content_block_delta", index: textIndex, delta: { type: "text_delta", text: d.content } } as StreamEvent;
      }
      for (const tc of d.tool_calls ?? []) {
        const i: number = tc.index ?? 0;
        if (!toolIndex.has(i)) {
          yield* close();
          const raw = String(tc.id || `call_${i}_${id}`);
          const block = { type: "tool_use", id: raw.replace(/[^a-zA-Z0-9_-]/g, "_"), name: tc.function?.name ?? "", input: {} };
          toolIndex.set(i, (open = content.length));
          args.set(i, "");
          content.push(block);
          yield { type: "content_block_start", index: open, content_block: block } as unknown as StreamEvent;
        } else if (tc.function?.name) {
          content[toolIndex.get(i)!].name += tc.function.name;
        }
        if (tc.function?.arguments) args.set(i, args.get(i)! + tc.function.arguments);
      }
      if (choice.finish_reason) stop = choice.finish_reason;
    }
    yield* close();

    for (const [i, idx] of toolIndex) {
      const raw = args.get(i) || "{}";
      try {
        content[idx].input = JSON.parse(raw);
      } catch {
        // A truncated call is reported to the model by the agent; otherwise
        // pass the bad text through so the model sees what it sent.
        content[idx].input = stop === "length" ? {} : { invalid_json_arguments: raw };
      }
    }
    // Some servers report "stop" even when they returned tool calls.
    const stop_reason = toolIndex.size > 0 && stop !== "length" ? "tool_use" : (STOP[stop ?? "stop"] ?? "end_turn");
    final = {
      id,
      type: "message",
      role: "assistant",
      model: fullModel,
      content,
      stop_reason,
      stop_sequence: null,
      usage: {
        input_tokens: Math.max(0, usage.prompt - usage.cached),
        output_tokens: usage.completion,
        cache_read_input_tokens: usage.cached,
        cache_creation_input_tokens: 0,
      },
    } as unknown as BetaMessage;
    yield { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.completion } } as unknown as StreamEvent;
    yield { type: "message_stop" } as StreamEvent;
  }

  const gen = (async function* () {
    try {
      yield* run();
    } catch (err) {
      failure = opts.signal.aborted ? new Anthropic.APIUserAbortError() : err;
      throw failure;
    } finally {
      done!();
    }
  })();

  return {
    [Symbol.asyncIterator]: () => gen,
    async finalMessage() {
      // Drain whatever the caller didn't read.
      for await (const _ of gen) void _;
      await finished;
      if (failure) throw failure;
      if (!final) throw new Error("stream ended without a message");
      return final;
    },
  };
}
