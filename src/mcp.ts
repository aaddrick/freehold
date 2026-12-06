import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { homeDir, type McpServerConfig } from "./config.js";

type Tool = Anthropic.Beta.Messages.BetaTool;
type ToolResultContent = Exclude<Anthropic.Beta.Messages.BetaToolResultBlockParam["content"], string | undefined>;

export interface McpServerStatus {
  name: string;
  /** "connecting" and "listing" are in-progress phases, seen only through onProgress. */
  state: "connecting" | "listing" | "connected" | "failed" | "disabled";
  error?: string;
  tools: string[];
  /** Time spent so far (final once connected or failed). */
  ms: number;
  /** Where a stdio server's stderr goes. */
  log?: string;
}

interface Connected {
  name: string;
  client: Client;
  tools: { name: string; description?: string; inputSchema: Record<string, unknown> }[];
}

export interface McpCallResult {
  content: ToolResultContent;
  isError: boolean;
  /** Plain-text rendering for the UI and hooks. */
  text: string;
}

const SEP = "__";
/** Tool names the API accepts: ^[a-zA-Z0-9_-]{1,128}$ (64 for some models). */
function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_");
}
export function mcpToolName(server: string, tool: string): string {
  return `mcp${SEP}${sanitize(server)}${SEP}${sanitize(tool)}`.slice(0, 64);
}

/**
 * Connects to the configured MCP servers once, at startup, and keeps the tool
 * list fixed afterwards so the tools block (and the prompt cache) stays stable
 * for the life of a session. A server that fails to start is reported, not
 * fatal.
 */
export class McpManager {
  private servers: Connected[] = [];
  /** Recent stderr per stdio server, to explain startup failures. */
  private stderrTail = new Map<string, string>();
  private byToolName = new Map<string, { server: Connected; tool: string }>();
  status: McpServerStatus[] = [];

  constructor(private configs: Record<string, McpServerConfig>) {}

  get hasServers(): boolean {
    return this.servers.length > 0;
  }

  /** Per-server connect timeout used when none is given. */
  static readonly DEFAULT_TIMEOUT_MS = 20_000;

  async connect(
    opts: { cwd: string; timeoutMs?: number; onProgress?: (s: McpServerStatus) => void } = { cwd: process.cwd() },
  ): Promise<McpServerStatus[]> {
    const timeout = opts.timeoutMs ?? McpManager.DEFAULT_TIMEOUT_MS;
    const report = (s: McpServerStatus) => {
      try {
        opts.onProgress?.(s);
      } catch {
        // a broken progress display must not break startup
      }
    };
    await Promise.all(
      Object.entries(this.configs).map(async ([name, cfg]) => {
        const start = Date.now();
        if (cfg.disabled) {
          const st: McpServerStatus = { name, state: "disabled", tools: [], ms: 0 };
          this.status.push(st);
          report(st);
          return;
        }
        const log = "url" in cfg ? undefined : this.logPath(name);
        report({ name, state: "connecting", tools: [], ms: 0, log });
        const client = new Client({ name: "freehold", version: "0.1.0" });
        try {
          const transport = this.transport(name, cfg, opts.cwd);
          await withTimeout(client.connect(transport, { timeout }), timeout, `no response after ${Math.round(timeout / 1000)}s`);
          report({ name, state: "listing", tools: [], ms: Date.now() - start, log });
          const tools: Connected["tools"] = [];
          let cursor: string | undefined;
          do {
            const page = await client.listTools(cursor ? { cursor } : undefined, { timeout });
            for (const t of page.tools) tools.push({ name: t.name, description: t.description, inputSchema: t.inputSchema as Record<string, unknown> });
            cursor = page.nextCursor;
          } while (cursor);
          const server: Connected = { name, client, tools };
          this.servers.push(server);
          for (const t of tools) this.byToolName.set(mcpToolName(name, t.name), { server, tool: t.name });
          const st: McpServerStatus = { name, state: "connected", tools: tools.map((t) => t.name), ms: Date.now() - start, log };
          this.status.push(st);
          report(st);
        } catch (err) {
          void client.close().catch(() => {});
          // Let the child's last stderr chunk arrive before reading it.
          await new Promise((r) => setTimeout(r, 50));
          const said = lastLine(this.stderrTail.get(name) ?? "");
          const why = describeError(err);
          const error = said && !why.includes(said) ? `${why}: ${said}` : why;
          const st: McpServerStatus = { name, state: "failed", error, tools: [], ms: Date.now() - start, log: said ? log : undefined };
          this.status.push(st);
          report(st);
        }
      }),
    );
    this.status.sort((a, b) => a.name.localeCompare(b.name));
    this.servers.sort((a, b) => a.name.localeCompare(b.name));
    return this.status;
  }

  private transport(name: string, cfg: McpServerConfig, cwd: string): Transport {
    if ("url" in cfg) {
      const init = { requestInit: { headers: expandEnv(cfg.headers ?? {}) } };
      return cfg.type === "sse" ? new SSEClientTransport(new URL(cfg.url), init) : new StreamableHTTPClientTransport(new URL(cfg.url), init);
    }
    if (!cfg.command) throw new Error(`${name}: needs "command" (stdio) or "url" (http)`);
    const t = new StdioClientTransport({
      command: cfg.command,
      args: cfg.args ?? [],
      env: { ...getDefaultEnvironment(), ...expandEnv(cfg.env ?? {}) },
      cwd: cfg.cwd ?? cwd,
      // Inherited stderr would draw over the TUI; keep it in a log instead.
      stderr: "pipe",
    });
    const log = this.logPath(name);
    try {
      fs.mkdirSync(path.dirname(log), { recursive: true });
      const out = fs.createWriteStream(log, { flags: "a" });
      (t.stderr as NodeJS.ReadableStream | null)?.pipe(out);
      (t.stderr as NodeJS.ReadableStream | null)?.on("data", (b: Buffer) => {
        this.stderrTail.set(name, ((this.stderrTail.get(name) ?? "") + b.toString("utf8")).slice(-2000));
      });
    } catch {
      (t.stderr as NodeJS.ReadableStream | null)?.resume();
    }
    return t;
  }

  logPath(name: string): string {
    return path.join(homeDir(), "mcp-logs", `${sanitize(name)}.log`);
  }

  /** Tool definitions for the Messages API, in a stable order. */
  tools(): Tool[] {
    return this.servers.flatMap((s) =>
      s.tools.map((t) => ({
        name: mcpToolName(s.name, t.name),
        description: `[MCP server "${s.name}", tool "${t.name}"] ${t.description ?? ""}`.trim().slice(0, 4000),
        input_schema: { type: "object", ...t.inputSchema } as Tool["input_schema"],
      })),
    );
  }

  owns(toolName: string): boolean {
    return this.byToolName.has(toolName);
  }

  describe(toolName: string): { server: string; tool: string } | null {
    const hit = this.byToolName.get(toolName);
    return hit ? { server: hit.server.name, tool: hit.tool } : null;
  }

  async call(toolName: string, input: unknown, opts: { signal: AbortSignal; timeoutMs: number }): Promise<McpCallResult> {
    const hit = this.byToolName.get(toolName);
    if (!hit) return { content: [{ type: "text", text: `Unknown MCP tool ${toolName}` }], isError: true, text: `Unknown MCP tool ${toolName}` };
    const res = await hit.server.client.callTool(
      { name: hit.tool, arguments: (input ?? {}) as Record<string, unknown> },
      undefined,
      { signal: opts.signal, timeout: opts.timeoutMs },
    );
    return convertResult(res);
  }

  async close(): Promise<void> {
    await Promise.all(this.servers.map((s) => s.client.close().catch(() => {})));
    this.servers = [];
    this.byToolName.clear();
  }
}

/** MCP CallToolResult -> tool_result content the Messages API accepts. */
export function convertResult(res: Record<string, unknown>): McpCallResult {
  const out: ToolResultContent = [];
  const text: string[] = [];
  const items = Array.isArray(res.content) ? (res.content as Record<string, any>[]) : [];
  for (const c of items) {
    if (c.type === "text") {
      out.push({ type: "text", text: String(c.text) });
      text.push(String(c.text));
    } else if (c.type === "image" && /^image\/(png|jpeg|gif|webp)$/.test(c.mimeType)) {
      out.push({ type: "image", source: { type: "base64", media_type: c.mimeType, data: c.data } });
      text.push(`[image ${c.mimeType}]`);
    } else if (c.type === "resource" && c.resource) {
      const body = typeof c.resource.text === "string" ? c.resource.text : `[binary resource ${c.resource.mimeType ?? ""}]`;
      const t = `<resource uri="${c.resource.uri}">\n${body}\n</resource>`;
      out.push({ type: "text", text: t });
      text.push(t);
    } else if (c.type === "resource_link") {
      const t = `[resource link: ${c.uri}${c.name ? ` (${c.name})` : ""}]`;
      out.push({ type: "text", text: t });
      text.push(t);
    } else {
      const t = `[${c.type} content omitted]`;
      out.push({ type: "text", text: t });
      text.push(t);
    }
  }
  if (items.length === 0 && res.structuredContent !== undefined) {
    const t = JSON.stringify(res.structuredContent, null, 2);
    out.push({ type: "text", text: t });
    text.push(t);
  }
  if (items.length === 0 && "toolResult" in res) {
    const t = JSON.stringify(res.toolResult, null, 2);
    out.push({ type: "text", text: t });
    text.push(t);
  }
  if (out.length === 0) {
    out.push({ type: "text", text: "(no output)" });
    text.push("(no output)");
  }
  return { content: out, isError: res.isError === true, text: text.join("\n") };
}

/** Short, single-line reasons: "command not found: foo" beats "spawn foo ENOENT". */
function describeError(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  if (e?.code === "ENOENT" && typeof e.path === "string") return `command not found: ${e.path}`;
  if (e?.code === "EACCES" && typeof e.path === "string") return `not executable: ${e.path}`;
  if (e?.code === "ECONNREFUSED") return "connection refused";
  const msg = err instanceof Error ? err.message : String(err);
  if (/connection closed/i.test(msg)) return "server exited during startup";
  return msg.split("\n")[0]!.slice(0, 200);
}

function lastLine(s: string): string {
  const lines = s.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return (lines.at(-1) ?? "").slice(0, 200);
}

/** `${VAR}` in env values refers to the harness's own environment. */
function expandEnv(env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) out[k] = String(v).replace(/\$\{(\w+)\}/g, (_, n) => process.env[n] ?? "");
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number, msg: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(msg)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}
