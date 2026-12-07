// A stdio MCP server for tests that serves whatever tools it's given, verbatim,
// so tests can offer odd names and input schemas the high-level SDK would refuse.
// Env knobs:
//   MCP_TOOLS          JSON list of tools ([{ name, description, inputSchema }]), served as-is.
//   MCP_REPORT         a file to write { cwd, env } to at startup, where env holds
//   MCP_REPORT_VARS    the comma-separated variables to record.
//   MCP_STDERR         printed to stderr at startup.
// Every tool call answers "called <tool> with <arguments as JSON>".
// The first argument is a tag that marks the process; it is otherwise unused.
import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const tools: unknown[] = JSON.parse(process.env.MCP_TOOLS ?? "[]");
if (process.env.MCP_STDERR) process.stderr.write(`${process.env.MCP_STDERR}\n`);
if (process.env.MCP_REPORT) {
  const vars = (process.env.MCP_REPORT_VARS ?? "").split(",").filter(Boolean);
  const env = Object.fromEntries(vars.map((v) => [v, process.env[v] ?? null]));
  fs.writeFileSync(process.env.MCP_REPORT, JSON.stringify({ cwd: process.cwd(), env }));
}

const server = new Server({ name: "raw", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }) as any);
server.setRequestHandler(CallToolRequestSchema, async (req) => ({
  content: [{ type: "text", text: `called ${req.params.name} with ${JSON.stringify(req.params.arguments ?? {})}` }],
}));
await server.connect(new StdioServerTransport());
