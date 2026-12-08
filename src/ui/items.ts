import { IMAGE_LABEL, type MessageParam } from "../agent.js";

export interface ToolCall {
  id: string;
  description: string;
  command: string;
  exitCode: number | null;
  failed: boolean;
  status: string;
  output: string;
}

export type Item =
  /** `head` follows the name on the first line; `text` is the lines below it. */
  | { kind: "banner"; head: string; text: string }
  | { kind: "user"; text: string; queued?: boolean }
  | { kind: "assistant"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tools"; calls: ToolCall[] }
  | { kind: "notice"; level: "info" | "warn" | "error"; text: string }
  | { kind: "context_edit"; note: string }
  | { kind: "shell"; command: string; output: string; shared: boolean; exitCode: number | null };

const HARNESS_TEXT = /^(<environment>|<meter>|\[harness\])/;

/** Rebuild the scrollback for a resumed session from its transcript. */
export function transcriptToItems(messages: MessageParam[]): Item[] {
  const items: Item[] = [];
  let group: ToolCall[] = [];
  const flush = () => {
    if (group.length) items.push({ kind: "tools", calls: group });
    group = [];
  };
  const results = new Map<string, { content: string; isError: boolean }>();
  for (const m of messages) {
    if (typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type === "tool_result") {
        const c = typeof b.content === "string" ? b.content : (b.content ?? []).map((x) => ("text" in x ? x.text : "")).join("");
        results.set(b.tool_use_id, { content: c, isError: !!b.is_error });
      }
    }
  }
  for (const m of messages) {
    const blocks = typeof m.content === "string" ? [{ type: "text" as const, text: m.content }] : m.content;
    for (const b of blocks) {
      if (b.type === "text") {
        if (HARNESS_TEXT.test(b.text)) continue;
        if (m.role === "user" && b.text.startsWith(IMAGE_LABEL)) {
          flush();
          items.push({ kind: "notice", level: "info", text: `attached image ${b.text.slice(IMAGE_LABEL.length).replace(/\]$/, "").trim()}` });
          continue;
        }
        flush();
        items.push(m.role === "user" ? { kind: "user", text: b.text } : { kind: "assistant", text: b.text });
      } else if (b.type === "tool_use" && m.role === "assistant") {
        const input = b.input as { command?: string; description?: string };
        const r = results.get(b.id);
        group.push({
          id: b.id,
          description: input.description ?? b.name,
          command: input.command ?? "",
          exitCode: null,
          failed: !!r?.isError,
          status: r?.isError ? "failed" : "ok",
          output: r?.content ?? "",
        });
      }
    }
  }
  flush();
  return items;
}

export function lastLines(s: string, n: number): string {
  const lines = s.replace(/\s+$/, "").split("\n");
  return lines.slice(-n).join("\n");
}
