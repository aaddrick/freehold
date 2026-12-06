// A stdio MCP server whose tools list is deliberately messy: names that collide
// once sanitized or truncated, and input schemas the API wouldn't accept.
// Extra plain tool names can be passed as arguments. Every tool echoes its name
// and arguments.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const long = "x".repeat(70);
const obj = { type: "object", properties: { v: { type: "string" } } };
const tools: Record<string, unknown>[] = [
  { name: "a.b", description: "dotted", inputSchema: obj },
  { name: "a_b", description: "underscored", inputSchema: obj },
  { name: `${long}1`, description: "long one", inputSchema: obj },
  { name: `${long}2`, description: "long two", inputSchema: obj },
  { name: "bad_type", description: "string schema", inputSchema: { type: "string" } },
  { name: "bad_props", description: "array properties", inputSchema: { type: "object", properties: [] } },
  { name: "no_type", description: "missing type", inputSchema: { properties: { v: { type: "string" } } } },
  { name: "no_schema", description: "d".repeat(10_000) },
  // zod unions come out as top-level anyOf/oneOf, which the API rejects
  {
    name: "union",
    description: "by id or by name",
    inputSchema: { anyOf: [{ type: "object", properties: { id: { type: "number" } }, required: ["id"] }, { type: "object", properties: { name: { type: "string" } }, required: ["name"] }] },
  },
  { name: "bad_union", description: "object or string", inputSchema: { oneOf: [{ type: "object", properties: {} }, { type: "string" }] } },
  ...process.argv.slice(2).map((name) => ({ name, inputSchema: obj })),
];

const server = new Server({ name: "messy", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }) as any);
server.setRequestHandler(CallToolRequestSchema, async (req) => ({
  content: [{ type: "text", text: `${req.params.name}:${JSON.stringify(req.params.arguments ?? {})}` }],
}));
// MCP_TEST_DELAY_MS: start slowly (background-connect tests).
const delay = Number(process.env.MCP_TEST_DELAY_MS ?? 0);
if (delay > 0) await new Promise((r) => setTimeout(r, delay));
await server.connect(new StdioServerTransport());
