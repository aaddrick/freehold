// A tiny stdio MCP server for tests.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "test", version: "1.0.0" });
server.registerTool("add", { description: "Add two numbers", inputSchema: { a: z.number(), b: z.number() } }, async ({ a, b }) => ({
  content: [{ type: "text", text: String(a + b) }],
}));
server.registerTool("fail", { description: "Always fails", inputSchema: {} }, async () => ({
  content: [{ type: "text", text: "nope" }],
  isError: true,
}));
// FIXTURE_DELAY_MS: start slowly, like a server that installs itself first.
const delay = Number(process.env.FIXTURE_DELAY_MS ?? 0);
if (delay > 0) await new Promise((r) => setTimeout(r, delay));
await server.connect(new StdioServerTransport());
