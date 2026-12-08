// A failed command that shows images, live and after a resume. The fake API
// accepts anything, so each request is checked against the Messages API's
// rule: a tool result marked as an error may only carry text.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, type Block } from "./harness/index.js";

/** A real 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const say = (text: string): Block[] => [{ type: "text", text }];

/** Fails the test where the real API would answer 400. */
function apiAccepts(req: any): void {
  req.messages.forEach((m: any, i: number) => {
    if (!Array.isArray(m.content)) return;
    m.content.forEach((b: any, j: number) => {
      if (b.type !== "tool_result" || b.is_error !== true || !Array.isArray(b.content)) return;
      const bad = b.content.filter((c: any) => c.type !== "text").map((c: any) => c.type);
      assert.deepEqual(bad, [], `messages.${i}.content.${j}.tool_result: all content must be type text if is_error is true`);
    });
  });
}

const resultsIn = (req: any): any[] => req.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "tool_result") : []));
const imagesOf = (r: any): any[] => (Array.isArray(r.content) ? r.content.filter((b: any) => b.type === "image") : []);
const textOf = (r: any): string => (typeof r.content === "string" ? r.content : r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n"));

function sessionId(stderr: string): string {
  const id = stderr.match(/^done .* · session (\S+)$/m)?.[1];
  assert.ok(id, `a session id on stderr:\n${stderr}`);
  return id;
}

test("failed-command-images: a command that fails still shows its images and exit code, and the request succeeds", { timeout: 60_000 }, async () => {
  const w = new World();
  fs.writeFileSync(path.join(w.cwd, "a.png"), PNG);
  const api = await fakeApi((req: any): Block[] => {
    apiAccepts(req);
    return resultsIn(req).length ? say("seen") : [{ type: "tool_use", id: "t1", name: "bash", input: { command: `echo a.png >> "$FREEHOLD_VIEW"; echo broke; exit 3`, description: "look, then fail" } }];
  });
  try {
    const r = await w.run(["-p", "go"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "seen");
    assert.equal(api.requests.length, 2);
    const [result] = resultsIn(api.requests[1]);
    assert.equal(imagesOf(result).length, 1, "the image reaches the model");
    assert.match(textOf(result), /broke/);
    assert.match(textOf(result), /exit code 3/);
  } finally {
    await api.close();
  }
});

test("failed-command-images: a saved session with a failed result that carries an image resumes", { timeout: 60_000 }, async () => {
  const w = new World();
  const api = await fakeApi((req: any): Block[] => {
    apiAccepts(req);
    return say("ok");
  });
  const env = { ANTHROPIC_BASE_URL: api.url };
  try {
    const first = await w.run(["-p", "hello"], { env });
    assert.equal(first.code, 0, first.stderr);
    const id = sessionId(first.stderr);
    const file = path.join(w.freeholdHome, "sessions", id, "transcript.json");
    const saved = [
      { role: "user", content: [{ type: "text", text: "look at the chart" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_old", name: "bash", input: { command: "plot", description: "plot" } }] },
      {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "toolu_old",
          is_error: true,
          content: [
            { type: "text", text: "FAIL\n[exit code 1, 0s]" },
            { type: "image", source: { type: "base64", media_type: "image/png", data: PNG.toString("base64") } },
          ],
        }],
      },
      { role: "assistant", content: [{ type: "text", text: "the plot failed" }] },
    ];
    fs.writeFileSync(file, JSON.stringify(saved));

    const again = await w.run(["-p", "--resume", id, "and now?"], { env });
    assert.equal(again.code, 0, again.stderr);
    assert.equal(again.stdout.trim(), "ok");
    const [result] = resultsIn(api.requests.at(-1));
    assert.equal(imagesOf(result).length, 1, "the image is still there");
    assert.match(textOf(result), /exit code 1/);
  } finally {
    await api.close();
  }
});
