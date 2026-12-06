// A tiny stand-in for an OpenAI-compatible Chat Completions server (streaming).
// `reply(request)` returns the chunks' deltas; every request is recorded.
// Return { status, body } to answer with an HTTP error instead.
import http from "node:http";
import type { AddressInfo } from "node:net";

export type Reply =
  | { text?: string[]; reasoning?: string[]; tools?: { id: string; name: string; args: string[] }[]; finish?: string; usage?: object }
  | { status: number; body: string };

export async function fakeOpenAI(reply: (req: any, headers: http.IncomingHttpHeaders) => Reply): Promise<{ url: string; requests: any[]; headers: http.IncomingHttpHeaders[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") return void res.writeHead(404).end();
      const params = JSON.parse(body);
      requests.push(params);
      headers.push(req.headers);
      const r = reply(params, req.headers);
      if ("status" in r) return void res.writeHead(r.status, { "content-type": "application/json" }).end(r.body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta: object, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      send({ role: "assistant" });
      for (const t of r.reasoning ?? []) send({ reasoning_content: t });
      for (const t of r.text ?? []) send({ content: t });
      (r.tools ?? []).forEach((tc, index) => {
        send({ tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.name, arguments: "" } }] });
        for (const a of tc.args) send({ tool_calls: [{ index, function: { arguments: a } }] });
      });
      send({}, r.finish ?? (r.tools?.length ? "tool_calls" : "stop"));
      res.write(`data: ${JSON.stringify({ id: "c1", choices: [], usage: r.usage ?? { prompt_tokens: 1000, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 800 } } })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/v1`, requests, headers, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}
