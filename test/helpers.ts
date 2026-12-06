import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import type { ModelClient } from "../src/agent.js";

type Block = { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown };
export type Script = (params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming) => {
  content: Block[];
  stop_reason?: string;
  delayMs?: number;
};

export function tmpHome(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "freehold-test-"));
  process.env.FREEHOLD_HOME = d;
  return d;
}

/** A ModelClient that answers from a script and records every request. */
export function fakeClient(steps: Script[]) {
  const requests: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming[] = [];
  let n = 0;
  const client: ModelClient = {
    stream(params, opts) {
      requests.push(JSON.parse(JSON.stringify(params)));
      const step = steps[Math.min(n++, steps.length - 1)]!(params);
      const message = {
        id: `msg_${n}`,
        type: "message",
        role: "assistant",
        model: params.model,
        content: step.content,
        stop_reason: step.stop_reason ?? (step.content.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn"),
        stop_details: null,
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
      } as unknown as Anthropic.Beta.Messages.BetaMessage;
      async function* events(): AsyncGenerator<Anthropic.Beta.Messages.BetaRawMessageStreamEvent> {
        if (step.delayMs) {
          await new Promise<void>((res, rej) => {
            const t = setTimeout(res, step.delayMs);
            opts.signal.addEventListener("abort", () => {
              clearTimeout(t);
              rej(Object.assign(new Error("aborted"), { name: "AbortError" }));
            });
          });
        }
        for (const [index, b] of step.content.entries()) {
          if (opts.signal.aborted) throw new Error("aborted");
          if (b.type === "text") {
            yield { type: "content_block_start", index, content_block: { type: "text", text: "", citations: null } } as any;
            for (const piece of b.text.match(/.{1,5}/gs) ?? []) {
              yield { type: "content_block_delta", index, delta: { type: "text_delta", text: piece } } as any;
            }
          } else {
            yield { type: "content_block_start", index, content_block: { ...b, input: {} } } as any;
          }
          yield { type: "content_block_stop", index } as any;
        }
      }
      const it = events();
      return Object.assign(it, { finalMessage: async () => message });
    },
  };
  return { client, requests };
}

export const bash = (id: string, command: string, description = "test command") => ({
  type: "tool_use" as const,
  id,
  name: "bash",
  input: { command, description },
});
export const text = (t: string) => ({ type: "text" as const, text: t });
