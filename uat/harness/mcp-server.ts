// A tiny stdio MCP server for tests.
// Env knobs for startup tests: MCP_TEST_DELAY_MS waits before answering,
// MCP_TEST_FAIL prints its value to stderr and exits 1.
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
if (process.env.MCP_TEST_FAIL) {
  process.stderr.write(`${process.env.MCP_TEST_FAIL}\n`);
  process.exit(1);
}
const delay = Number(process.env.MCP_TEST_DELAY_MS ?? 0);
if (delay > 0) await new Promise((r) => setTimeout(r, delay));
await server.connect(new StdioServerTransport());
