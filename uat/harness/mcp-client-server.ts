// A stdio MCP server for tests that records who connected to it.
// Env knobs:
//   MCP_CLIENT_REPORT  a file to write the client's { name, version } to once it has initialized.
// It offers no tools. The first argument is a tag that marks the process; it is otherwise unused.
import fs from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "client-report", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
server.oninitialized = () => {
  if (process.env.MCP_CLIENT_REPORT) fs.writeFileSync(process.env.MCP_CLIENT_REPORT, JSON.stringify(server.getClientVersion() ?? null));
};
await server.connect(new StdioServerTransport());
