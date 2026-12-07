// A stand-in for the Messages API that can stop mid-reply: like fake-api.ts,
// but `reply(request)` may return `{ partial: "text" }` to stream that text and
// then hold the response open (the model is still "writing") until the client
// gives up. Every request is recorded.
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { Block } from "./fake-api.js";

export type PartialReply = Block[] | { partial: string };

export async function partialApi(reply: (req: any) => PartialReply | Promise<PartialReply>): Promise<{ url: string; requests: any[]; close: () => Promise<void> }> {
  const requests: any[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", async () => {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
        res.writeHead(404).end();
        return;
      }
      const params = JSON.parse(body);
      requests.push(params);
      const out = await reply(params);
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": `req_${++n}` });
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send("message_start", {
        message: {
          id: `msg_${n}`, type: "message", role: "assistant", model: params.model, content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
        },
      });
      if (!Array.isArray(out)) {
        send("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        send("content_block_delta", { index: 0, delta: { type: "text_delta", text: out.partial } });
        return; // held open: no content_block_stop, no message_stop
      }
      out.forEach((b, index) => {
        if (b.type === "text") {
          send("content_block_start", { index, content_block: { type: "text", text: "" } });
          send("content_block_delta", { index, delta: { type: "text_delta", text: b.text } });
        } else if (b.type === "thinking") {
          send("content_block_start", { index, content_block: { type: "thinking", thinking: "", signature: "" } });
          send("content_block_delta", { index, delta: { type: "thinking_delta", thinking: b.thinking } });
          send("content_block_delta", { index, delta: { type: "signature_delta", signature: "sig" } });
        } else {
          send("content_block_start", { index, content_block: { type: "tool_use", id: b.id, name: b.name, input: {} } });
          send("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(b.input) } });
        }
        send("content_block_stop", { index });
      });
      const stop = out.some((b) => b.type === "tool_use") ? "tool_use" : "end_turn";
      send("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
      send("message_stop", {});
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests, close: () => new Promise((r) => { server.close(() => r()); server.closeAllConnections(); }) };
}
