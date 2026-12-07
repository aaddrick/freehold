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
import { VERSION } from "./version.js";

type Tool = Anthropic.Beta.Messages.BetaTool;
type ToolResultContent = Exclude<Anthropic.Beta.Messages.BetaToolResultBlockParam["content"], string | undefined>;

export interface McpServerStatus {
  name: string;
  /** "connecting" and "listing" are in-progress phases. */
  state: "connecting" | "listing" | "connected" | "failed" | "disabled";
  error?: string;
  tools: string[];
  /** Time spent so far (final once connected or failed). */
  ms: number;
  /** Where a stdio server's stderr goes. */
  log?: string;
  /** When it started connecting (for live timers). */
  startedAt?: number;
  /**
   * Left out of the session's tools: it was still starting when the tool
   * list was fixed (skipped, or connected too late to be added).
   */
  excluded?: boolean;
  /** Problems that didn't stop the server, e.g. tools skipped for an unusable input schema. */
  warnings?: string[];
}

interface McpTool {
  /** The tool's name on its server. */
  name: string;
  /** mcpToolName() for this tool; apiName differs only when that clashes with another server's tool. */
  baseName: string;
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
  /** Every usable tool the server listed. */
  listed: McpTool[];
  /** The ones in the session (a name clash that hashing can't fix drops one). */
  tools: McpTool[];
  /** Warnings from listing the tools (naming warnings are added by assignNames). */
  warnings: string[];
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
 *
 * Connecting can run in the background (interactive mode). The tool list is
 * fixed by `freeze()`, which the agent calls before its first model call
 * (after waiting for `settled()`); a server still starting then is left out,
 * and if it connects later its tools are not added.
 */
export class McpManager {
  private servers: Connected[] = [];
  /** Recent stderr per stdio server, to explain startup failures. */
  private stderrTail = new Map<string, string>();
  private byToolName = new Map<string, { server: Connected; tool: string }>();
  private states = new Map<string, McpServerStatus>();
  /** Clients still connecting, so close() can stop them too. */
  private connecting = new Set<Client>();
  private listeners = new Set<(s: McpServerStatus) => void>();
  private _frozen = false;

  constructor(private configs: Record<string, McpServerConfig>) {}

  /** Every server connect() was asked to start, by name, with its latest state. */
  get status(): McpServerStatus[] {
    return [...this.states.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Servers still connecting or listing tools (including ones already left out). */
  get starting(): McpServerStatus[] {
    return this.status.filter(inProgress);
  }

  /** Servers still starting that would still make it into the tool list. */
  get pending(): McpServerStatus[] {
    return this.starting.filter((s) => !s.excluded);
  }

  /** Whether the tool list is fixed. */
  get frozen(): boolean {
    return this._frozen;
  }

  /**
   * Fix the tool list. Servers still starting are left out (marked
   * `excluded`); returns them the first time, [] after.
   */
  freeze(): McpServerStatus[] {
    if (this._frozen) return [];
    this._frozen = true;
    const skipped = this.pending;
    for (const s of skipped) this.setState({ ...s, excluded: true });
    // Final names for exactly the servers in the session; nothing is added after this.
    this.assignNames();
    return skipped;
  }

  /** Resolves once no server that could still join the tool list is starting. */
  settled(): Promise<void> {
    if (this.pending.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const off = this.subscribe(() => {
        if (this.pending.length > 0) return;
        off();
        resolve();
      });
    });
  }

  /** Called on every status change. Returns an unsubscribe function. */
  subscribe(fn: (s: McpServerStatus) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private setState(s: McpServerStatus): void {
    this.states.set(s.name, s);
    for (const fn of [...this.listeners]) {
      try {
        fn(s);
      } catch {
        // a broken listener must not break startup
      }
    }
  }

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
      // Once left out, a server stays left out; it keeps its start time for timers.
      const prev = this.states.get(s.name);
      const st: McpServerStatus = { ...s, startedAt: prev?.startedAt ?? s.startedAt, excluded: prev?.excluded || s.excluded || undefined };
      if (!st.excluded) delete st.excluded;
      this.setState(st);
      try {
        opts.onProgress?.(st);
      } catch {
        // a broken progress display must not break startup
      }
      return st;
    };
    // Register every server synchronously, so `pending` is right as soon as this returns its promise.
    const start = Date.now();
    for (const [name, cfg] of Object.entries(this.configs)) {
      if (cfg.disabled) report({ name, state: "disabled", tools: [], ms: 0 });
      else report({ name, state: "connecting", tools: [], ms: 0, log: "url" in cfg ? undefined : this.logPath(name), startedAt: start, excluded: this._frozen || undefined });
    }
    await Promise.all(
      Object.entries(this.configs).map(async ([name, cfg]) => {
        if (cfg.disabled) return;
        const log = "url" in cfg ? undefined : this.logPath(name);
        const client = new Client({ name: "freehold", version: VERSION });
        this.connecting.add(client);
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
                baseName: mcpToolName(name, t.name),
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
          this.connecting.delete(client);
          const late = this._frozen;
          const st: McpServerStatus = { name, state: "connected", tools: tools.map((t) => t.name), ms: Date.now() - start, log, excluded: late || undefined };
          if (warnings.length) st.warnings = warnings;
          if (late) {
            // The tool list is fixed: adding tools now would change it (and maybe names) mid-session.
            void client.close().catch(() => {});
            report(st);
          } else {
            this.servers.push({ name, client, listed: tools, tools, warnings });
            this.servers.sort((a, b) => a.name.localeCompare(b.name));
            report(st);
            this.assignNames();
          }
        } catch (err) {
          this.connecting.delete(client);
          void client.close().catch(() => {});
          // Let the child's last stderr chunk arrive before reading it.
          await new Promise((r) => setTimeout(r, 50));
          const said = lastLine(this.stderrTail.get(name) ?? "");
          const why = describeError(err);
          const error = said && !why.includes(said) ? `${why}: ${said}` : why;
          report({ name, state: "failed", error, tools: [], ms: Date.now() - start, log: said ? log : undefined });
        }
      }),
    );
    return this.status;
  }

  /**
   * Gives every tool a unique API name and builds the dispatch map. Names that
   * still clash after mcpToolName() get the hashed form; a clash that survives
   * that too (a hash collision) drops the later tool with a warning, because
   * duplicate names make the API reject every request.
   *
   * Names are a function of the set of servers in the session only (recomputed
   * from scratch, servers in name order), so they're the same on every start
   * with the same servers. It runs as servers connect, so tools() is usable
   * before the freeze, and finally in freeze(); after that no server is added,
   * so names can't change.
   */
  private assignNames(): void {
    const count = new Map<string, number>();
    for (const s of this.servers) for (const t of s.listed) count.set(t.baseName, (count.get(t.baseName) ?? 0) + 1);
    this.byToolName.clear();
    for (const s of this.servers) {
      const warnings = [...s.warnings];
      s.tools = s.listed.filter((t) => {
        t.apiName = count.get(t.baseName)! > 1 ? hashedName(s.name, t.name) : t.baseName;
        if (this.byToolName.has(t.apiName)) {
          warnings.push(`skipped tool "${t.name}": its name ${t.apiName} is already taken`);
          return false;
        }
        this.byToolName.set(t.apiName, { server: s, tool: t.name });
        return true;
      });
      const prev = this.states.get(s.name);
      if (!prev) continue;
      const tools = s.tools.map((t) => t.name);
      if (JSON.stringify([prev.tools, prev.warnings ?? []]) === JSON.stringify([tools, warnings])) continue;
      const next: McpServerStatus = { ...prev, tools };
      if (warnings.length) next.warnings = warnings;
      else delete next.warnings;
      this.setState(next);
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
    await Promise.all([...this.servers.map((s) => s.client), ...this.connecting].map((c) => c.close().catch(() => {})));
    this.servers = [];
    this.connecting.clear();
    this.byToolName.clear();
  }
}

function inProgress(s: McpServerStatus): boolean {
  return s.state === "connecting" || s.state === "listing";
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
