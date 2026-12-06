import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { z } from "zod";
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
  /** Problems that didn't stop the server, e.g. tools skipped for an unusable input schema. */
  warnings?: string[];
}

interface McpTool {
  /** The tool's name on its server. */
  name: string;
  /** The name the model sees (unique across all servers). */
  apiName: string;
  description?: string;
  inputSchema: Tool["input_schema"];
  /** Added to the description, e.g. the alternatives of a flattened anyOf. */
  note?: string;
}

interface Connected {
  name: string;
  client: Client;
  tools: McpTool[];
  status: McpServerStatus;
}

export interface McpCallResult {
  content: ToolResultContent;
  isError: boolean;
  /** Plain-text rendering for the UI and hooks. */
  text: string;
}

const SEP = "__";
/** Tool names the API accepts: ^[a-zA-Z0-9_-]{1,128}$ (64 for some models). */
const MAX_NAME = 64;
/** Cap on the description we send per tool (prefix included). */
const MAX_DESCRIPTION = 4000;
function sanitize(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, "_");
}
/** Short stable id for a server/tool pair, so it's the same on every start. */
function shortHash(server: string, tool: string): string {
  return createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
}
function hashedName(server: string, tool: string): string {
  const suffix = `_${shortHash(server, tool)}`;
  return `mcp${SEP}${sanitize(server)}${SEP}${sanitize(tool)}`.slice(0, MAX_NAME - suffix.length) + suffix;
}
/**
 * The API name for an MCP tool: `mcp__<server>__<tool>`. When sanitizing or
 * truncating loses information (so two tools could end up with the same
 * name), a hash of the original server and tool names is appended. The name
 * depends only on the pair, so it stays the same across restarts. The manager
 * also hashes names that still collide (e.g. server "a__b" + tool "c" vs
 * server "a" + tool "b__c").
 */
export function mcpToolName(server: string, tool: string): string {
  const plain = `mcp${SEP}${sanitize(server)}${SEP}${sanitize(tool)}`;
  const lossless = plain.length <= MAX_NAME && sanitize(server) === server && sanitize(tool) === tool && tool.length > 0;
  return lossless ? plain : hashedName(server, tool);
}

/**
 * Makes an MCP tool's inputSchema acceptable as a Messages API input_schema:
 * a JSON object with top-level `type: "object"` (filled in when missing),
 * `properties` an object and `required` a list of strings when present
 * (BetaTool.InputSchema in the SDK; MCP's own Tool type says the same).
 * The API rejects allOf/anyOf/oneOf at the top level (nested ones are fine),
 * so those are flattened into one object schema; for anyOf/oneOf `note`
 * describes the alternatives for the tool description, and the server still
 * validates the call. Returns a reason instead when it can't be fixed.
 */
export function normalizeInputSchema(raw: unknown): { schema: Tool["input_schema"]; note?: string } | { error: string } {
  if (raw === undefined || raw === null) return { schema: { type: "object", properties: {} } };
  let s: unknown;
  try {
    const json = JSON.stringify(raw);
    if (json === undefined) return { error: "input schema is not JSON" };
    s = JSON.parse(json);
  } catch (err) {
    return { error: `input schema is not JSON (${err instanceof Error ? err.message : String(err)})` };
  }
  if (!isPlainObject(s)) return { error: `input schema is ${Array.isArray(s) ? "an array" : typeof s}, not a JSON object` };
  const notes: string[] = [];
  const out = flattenSchema(s, s, "input schema", notes, 0);
  if (typeof out === "string") return { error: out };
  const note = notes.join(" ");
  return note ? { schema: out as Tool["input_schema"], note: note.length > 1000 ? `${note.slice(0, 999)}…` : note } : { schema: out as Tool["input_schema"] };
}

type Schema = Record<string, unknown>;

/** Checks an object schema in place (fills in `type`). Returns an error or null. */
function checkObjectSchema(s: Schema, where: string): string | null {
  const type = s.type;
  if (type === undefined || (Array.isArray(type) && type.includes("object"))) s.type = "object";
  else if (type !== "object") return `${where} has type ${JSON.stringify(type)}, not "object"`;
  if (s.properties === null) delete s.properties;
  else if (s.properties !== undefined && !isPlainObject(s.properties)) return `${where} "properties" is not an object`;
  if (s.required === null) delete s.required;
  else if (s.required !== undefined && !(Array.isArray(s.required) && s.required.every((r) => typeof r === "string"))) {
    return `${where} "required" is not a list of strings`;
  }
  return null;
}

/**
 * One object schema with no top-level allOf/anyOf/oneOf. Branches are
 * flattened the same way first (they are top level too); nothing inside
 * `properties` is touched.
 */
function flattenSchema(s: Schema, root: Schema, where: string, notes: string[], depth: number): Schema | string {
  if (depth > 8) return `${where} nests allOf/anyOf/oneOf too deeply`;
  const out: Schema = { ...s };
  const err = checkObjectSchema(out, where);
  if (err) return err;
  for (const kw of ["allOf", "anyOf", "oneOf"] as const) {
    if (!(kw in out)) continue;
    const list = out[kw];
    delete out[kw];
    if (!Array.isArray(list) || list.length === 0) return `${where} "${kw}" is not a non-empty list`;
    const branches: Schema[] = [];
    for (const [i, raw] of list.entries()) {
      const bw = `${where} ${kw} branch ${i + 1}`;
      const b = resolveLocalRef(raw, root);
      if (!isPlainObject(b)) return `${bw} is not an object schema`;
      if (typeof b.$ref === "string") return `${bw} is a $ref that can't be resolved (${b.$ref})`;
      const f = flattenSchema(b, root, bw, notes, depth + 1);
      if (typeof f === "string") return f;
      branches.push(f);
    }
    const req = (x: Schema) => (x.required as string[] | undefined) ?? [];
    for (const b of branches) mergeProperties(out, b, kw === "allOf" ? "allOf" : "anyOf");
    let required = new Set(req(out));
    if (kw === "allOf") {
      for (const b of branches) for (const r of req(b)) required.add(r);
    } else {
      // Only what every alternative requires is required overall.
      const common = req(branches[0]!).filter((r) => branches.every((b) => req(b).includes(r)));
      required = new Set([...required, ...common]);
      const alts = branches.map((b, i) => `(${i + 1}) ${req(b).length ? `required: ${req(b).join(", ")}` : "no required keys"}`);
      notes.push(`Input must match ${kw === "oneOf" ? "exactly one" : "at least one"} of these alternatives: ${alts.join("; ")}.`);
    }
    if (required.size) out.required = [...required];
    else delete out.required;
  }
  return out;
}

/** Adds b's properties to out's; a property defined differently in both gets an inner allOf/anyOf of the two. */
function mergeProperties(out: Schema, b: Schema, combine: "allOf" | "anyOf"): void {
  if (!isPlainObject(b.properties)) return;
  const props: Schema = { ...((out.properties as Schema | undefined) ?? {}) };
  for (const [k, v] of Object.entries(b.properties)) {
    if (!(k in props)) props[k] = v;
    else if (JSON.stringify(props[k]) !== JSON.stringify(v)) props[k] = { [combine]: [props[k], v] };
  }
  out.properties = props;
}

/** Follows `#/$defs/X` and `#/definitions/X` refs against the root schema. */
function resolveLocalRef(v: unknown, root: Schema): unknown {
  for (let i = 0; i < 8 && isPlainObject(v) && typeof v.$ref === "string"; i++) {
    const m = /^#\/(\$defs|definitions)\/(.+)$/.exec(v.$ref);
    const defs = m ? root[m[1]!] : undefined;
    const name = m?.[2]!.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(defs) || name === undefined || !isPlainObject(defs[name])) return v;
    const { $ref: _, ...rest } = v;
    v = { ...(defs[name] as Schema), ...rest };
  }
  return v;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * tools/list result, checked loosely: the SDK's listTools() rejects the whole
 * page when one tool's schema is off, so tools are checked one at a time here.
 */
const LooseListToolsResult = z.looseObject({ tools: z.array(z.unknown()), nextCursor: z.unknown().optional() });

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
          const tools: McpTool[] = [];
          const warnings: string[] = [];
          const seen = new Set<string>();
          const cursors = new Set<string>();
          let listed = 0;
          let cursor: string | undefined;
          do {
            const page = await client.request({ method: "tools/list", params: cursor ? { cursor } : undefined }, LooseListToolsResult, { timeout });
            for (const t of page.tools) {
              listed++;
              if (!isPlainObject(t) || typeof t.name !== "string" || !t.name) {
                warnings.push(`skipped tool #${listed}: no name`);
                continue;
              }
              if (seen.has(t.name)) {
                warnings.push(`skipped tool "${t.name}": listed twice`);
                continue;
              }
              const norm = normalizeInputSchema(t.inputSchema);
              if ("error" in norm) {
                warnings.push(`skipped tool "${t.name}": ${norm.error}`);
                continue;
              }
              seen.add(t.name);
              tools.push({
                name: t.name,
                apiName: mcpToolName(name, t.name),
                description: typeof t.description === "string" ? t.description : undefined,
                inputSchema: norm.schema,
                note: norm.note,
              });
            }
            cursor = typeof page.nextCursor === "string" && page.nextCursor ? page.nextCursor : undefined;
            if (cursor && cursors.has(cursor)) {
              warnings.push("tool list pagination repeated a cursor; stopped listing");
              cursor = undefined;
            }
            if (cursor) cursors.add(cursor);
          } while (cursor);
          const st: McpServerStatus = { name, state: "connected", tools: tools.map((t) => t.name), ms: Date.now() - start, log };
          if (warnings.length) st.warnings = warnings;
          this.servers.push({ name, client, tools, status: st });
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
    this.assignNames();
    return this.status;
  }

  /**
   * Gives every tool a unique API name and builds the dispatch map. Names that
   * still clash after mcpToolName() get the hashed form; a clash that survives
   * that too (a hash collision) drops the later tool with a warning, because
   * duplicate names make the API reject every request.
   */
  private assignNames(): void {
    const count = new Map<string, number>();
    for (const s of this.servers) for (const t of s.tools) count.set(t.apiName, (count.get(t.apiName) ?? 0) + 1);
    this.byToolName.clear();
    for (const s of this.servers) {
      s.tools = s.tools.filter((t) => {
        if (count.get(t.apiName)! > 1) t.apiName = hashedName(s.name, t.name);
        if (this.byToolName.has(t.apiName)) {
          (s.status.warnings ??= []).push(`skipped tool "${t.name}": its name ${t.apiName} is already taken`);
          return false;
        }
        this.byToolName.set(t.apiName, { server: s, tool: t.name });
        return true;
      });
      s.status.tools = s.tools.map((t) => t.name);
    }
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
        name: t.apiName,
        description: capDescription(`[MCP server "${s.name}", tool "${t.name}"] ${t.description ?? ""}`.trim(), t.note),
        input_schema: t.inputSchema,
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

function capDescription(d: string, note?: string): string {
  const room = note ? MAX_DESCRIPTION - note.length - 1 : MAX_DESCRIPTION;
  const body = d.length <= room ? d : `${d.slice(0, room - 15)}… (truncated)`;
  return note ? `${body}\n${note}` : body;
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
