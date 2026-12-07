// A tiny stand-in for an OpenAI-compatible Chat Completions server (streaming),
// for tests of other providers. Point a provider's `base_url` at `url`.
// `reply(request)` decides the content blocks, as with fakeApi; a "thinking"
// block is streamed as `reasoning_content`. Every request is recorded, with its
// path in `paths` and its HTTP headers in `headers`. `usage` is the usage
// reported for every call; extra fields (e.g. prompt_tokens_details) are sent as given.
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Block } from "./fake-api.js";

export async function fakeOpenAI(
  reply: (req: any) => Block[] | Promise<Block[]>,
  opts: { usage?: { prompt_tokens: number; completion_tokens: number; [field: string]: unknown } } = {},
): Promise<{ url: string; requests: any[]; paths: string[]; headers: http.IncomingHttpHeaders[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const paths: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
        res.writeHead(404).end();
        return;
      }
      const params = JSON.parse(body);
      requests.push(params);
      paths.push(req.url);
      headers.push(req.headers);
      const blocks = await reply(params);
      if (res.destroyed) return;
      const id = `chatcmpl-${++n}`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (choice: object | null, extra: object = {}) =>
        res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", model: params.model, choices: choice ? [choice] : [], ...extra })}\n\n`);
      let tool = 0;
      for (const b of blocks) {
        if (b.type === "text") send({ index: 0, delta: { role: "assistant", content: b.text }, finish_reason: null });
        else if (b.type === "thinking") send({ index: 0, delta: { role: "assistant", reasoning_content: b.thinking }, finish_reason: null });
        else send({ index: 0, delta: { tool_calls: [{ index: tool++, id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } }] }, finish_reason: null });
      }
      send({ index: 0, delta: {}, finish_reason: tool > 0 ? "tool_calls" : "stop" });
      send(null, { usage: { ...(opts.usage ?? { prompt_tokens: 1000, completion_tokens: 20 }), total_tokens: 0 } });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, requests, paths, headers, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}
