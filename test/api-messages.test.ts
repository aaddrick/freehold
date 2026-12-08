import { test } from "node:test";
import assert from "node:assert/strict";
import { apiMessages } from "../src/agent.js";

const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAA" } } as const;

test("apiMessages: an error result with an image loses the flag and gains an [error] line", () => {
  const msgs: any = [{ role: "user", content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: [{ type: "text", text: "x" }, img] }] }];
  const out: any = apiMessages(msgs);
  assert.equal(out[0].content[0].is_error, undefined);
  assert.deepEqual(out[0].content[0].content.map((c: any) => c.type), ["text", "text", "image"]);
  assert.equal(out[0].content[0].content[0].text, "[error]");
  assert.equal(msgs[0].content[0].is_error, true, "the transcript itself is untouched");
});

test("apiMessages: text-only errors and string content pass through as the same objects", () => {
  const msgs: any = [
    { role: "user", content: "hi" },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t", is_error: true, content: "boom" }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "u", is_error: true, content: [{ type: "text", text: "boom" }] }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "v", content: [img] }] },
  ];
  const out = apiMessages(msgs);
  out.forEach((m, i) => assert.equal(m, msgs[i]));
});
