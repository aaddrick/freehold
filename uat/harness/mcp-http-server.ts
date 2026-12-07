// An MCP server reached over HTTP, run inside the test process, for tests of
// remote servers. It serves one tool, `echo`, which answers "echo: <text>",
// over streamable HTTP at `url` (/mcp) and over the older SSE transport at
// `sseUrl` (/sse, posting to /messages). Every HTTP request it gets is recorded
// with its method, path and headers in `requests`.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { z } from "zod";

export type HttpRequestSeen = { method: string; path: string; headers: http.IncomingHttpHeaders };

function newServer(): McpServer {
  const server = new McpServer({ name: "http-test", version: "1.0.0" });
  server.registerTool("echo", { description: "Echo some text", inputSchema: { text: z.string() } }, async ({ text }) => ({
    content: [{ type: "text", text: `echo: ${text}` }],
  }));
  return server;
}

export async function mcpHttpServer(): Promise<{ url: string; sseUrl: string; requests: HttpRequestSeen[]; close: () => Promise<void> }> {
  const requests: HttpRequestSeen[] = [];
  const sse = new Map<string, SSEServerTransport>();
  const open = new Set<{ close: () => Promise<void> }>();
  const http_ = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push({ method: req.method ?? "", path: url.pathname, headers: req.headers });
    try {
      if (url.pathname === "/mcp") {
        // Stateless: a fresh server and transport for every request.
        const server = newServer();
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        open.add(server);
        res.on("close", () => {
          open.delete(server);
          void transport.close();
          void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(req, res);
      } else if (url.pathname === "/sse" && req.method === "GET") {
        const server = newServer();
        const transport = new SSEServerTransport("/messages", res);
        sse.set(transport.sessionId, transport);
        open.add(server);
        res.on("close", () => {
          sse.delete(transport.sessionId);
          open.delete(server);
          void server.close();
        });
        await server.connect(transport);
      } else if (url.pathname === "/messages" && req.method === "POST") {
        const transport = sse.get(url.searchParams.get("sessionId") ?? "");
        if (!transport) res.writeHead(404).end("no such session");
        else await transport.handlePostMessage(req, res);
      } else {
        res.writeHead(404).end();
      }
    } catch (err) {
      if (!res.headersSent) res.writeHead(500).end(String(err));
    }
  });
  await new Promise<void>((r) => http_.listen(0, "127.0.0.1", r));
  const { port } = http_.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    sseUrl: `http://127.0.0.1:${port}/sse`,
    requests,
    close: async () => {
      await Promise.all([...open].map((s) => s.close().catch(() => {})));
      await new Promise<void>((r) => {
        http_.close(() => r());
        http_.closeAllConnections();
      });
    },
  };
}
