// The model looking at images through $FREEHOLD_VIEW, and the limit on how
// many images the context can carry. The TUI test skips without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, fakeOpenAI, noPty as skip, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** A real 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
/** A PNG of 3.5 MB: one of the largest a request takes. */
const BIG_PNG = Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(3.5 * 1024 * 1024)]);

const say = (text: string): Block[] => [{ type: "text", text }];

function put(w: World, file: string, content: Buffer): string {
  const full = path.resolve(w.cwd, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

/** A model that runs `command` once, then says "seen". */
const runsOnce = (command: string) => (req: any): Block[] => {
  const last = req.messages.at(-1);
  const afterTool = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");
  return afterTool ? say("seen") : [{ type: "tool_use", id: "t1", name: "bash", input: { command, description: "look at it" } }];
};

/** The tool result in the request that follows the command. */
function toolResult(req: any): any {
  const r = req.messages.at(-1).content.find((b: any) => b.type === "tool_result");
  assert.ok(r, `a tool result in ${JSON.stringify(req.messages.at(-1)).slice(0, 1000)}`);
  return r;
}
const imagesOf = (r: any): any[] => (Array.isArray(r.content) ? r.content.filter((b: any) => b.type === "image") : []);
const textOf = (r: any): string => (typeof r.content === "string" ? r.content : r.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n"));

async function headless(w: World, command: string, prompt = "go") {
  const api = await fakeApi(runsOnce(command));
  try {
    const r = await w.run(["-p", prompt], { env: { ANTHROPIC_BASE_URL: api.url } });
    return { r, requests: api.requests };
  } finally {
    await api.close();
  }
}

test("model-views-images: an image path written to $FREEHOLD_VIEW comes back with the command's result", { timeout: 60_000 }, async () => {
  const w = new World();
  put(w, "shots/a.png", PNG);
  const { r, requests } = await headless(w, `echo looking; echo shots/a.png >> "$FREEHOLD_VIEW"`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "seen");
  const result = toolResult(requests[1]);
  assert.match(textOf(result), /looking/);
  assert.deepEqual(imagesOf(result).map((b) => b.source), [{ type: "base64", media_type: "image/png", data: PNG.toString("base64") }]);
  assert.match(r.stderr, /looked at image shots\/a\.png/);
});

test("model-views-images: a command can make an image and look at it by absolute path", { timeout: 60_000 }, async () => {
  const w = new World();
  put(w, "src.png", PNG);
  fs.mkdirSync(path.join(w.cwd, "out"));
  const { r, requests } = await headless(w, `cd out && cp ../src.png made.png && echo "$PWD/made.png" >> "$FREEHOLD_VIEW"`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(imagesOf(toolResult(requests[1])).length, 1);
});

test("model-views-images: a missing, too large or non-image file comes back as a reason", { timeout: 60_000 }, async () => {
  const w = new World();
  put(w, "huge.png", Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(6 * 1024 * 1024)]));
  w.write("notes.png", "not a picture");
  const { r, requests } = await headless(w, `printf 'gone.png\\nhuge.png\\nnotes.png\\n' >> "$FREEHOLD_VIEW"`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "seen", "the request after it still succeeds");
  const result = toolResult(requests[1]);
  assert.equal(imagesOf(result).length, 0);
  const text = textOf(result);
  assert.match(text, /gone\.png.*not found/);
  assert.match(text, /huge\.png.*too large/);
  assert.match(text, /notes\.png.*not a PNG, JPEG, GIF or WebP image/);
});

test("model-views-images: other providers get the image too", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => say("wrong provider"));
  const oa = await fakeOpenAI((req: any): Block[] =>
    req.messages.some((m: any) => m.role === "tool") ? say("seen") : [{ type: "tool_use", id: "t1", name: "bash", input: { command: `echo a.png >> "$FREEHOLD_VIEW"`, description: "look" } }],
  );
  const w = new World();
  w.configure({ providers: { local: { base_url: oa.url } } });
  put(w, "a.png", PNG);
  try {
    const r = await w.run(["-p", "go", "-m", "local/vision"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const urls = oa.requests[1].messages
      .filter((m: any) => m.role === "user" && Array.isArray(m.content))
      .flatMap((m: any) => m.content.filter((p: any) => p.type === "image_url").map((p: any) => p.image_url.url));
    assert.deepEqual(urls, [`data:image/png;base64,${PNG.toString("base64")}`]);
  } finally {
    await api.close();
    await oa.close();
  }
});

test("model-views-images: the system prompt tells the model about $FREEHOLD_VIEW", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await new World().run(["-p", "hi"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(JSON.stringify(api.requests[0].system), /\$FREEHOLD_VIEW/);
  } finally {
    await api.close();
  }
});

test("model-views-images: the TUI shows which images the model looked at", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  put(w, "chart.png", PNG);
  const api = await fakeApi(runsOnce(`echo chart.png >> "$FREEHOLD_VIEW"`));
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("check the chart");
    await t.waitFor("the reply", () => t.text().includes("seen"));
    assert.match(t.text(), /looked at image chart\.png/);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("model-views-images: once the context's images are full, the model's next one is refused with a reason", { timeout: 90_000 }, async () => {
  const w = new World();
  const names = Array.from({ length: 8 }, (_, i) => `big${i}.png`);
  for (const n of names) put(w, n, BIG_PNG);
  const { r, requests } = await headless(w, `printf '%s\\n' ${names.join(" ")} >> "$FREEHOLD_VIEW"`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "seen", "the request still goes");
  const result = toolResult(requests[1]);
  const shown = imagesOf(result).length;
  assert.ok(shown >= 1 && shown < names.length, `some but not all shown (${shown})`);
  assert.match(textOf(result), new RegExp(`${names[shown]}.*(context|request)`), textOf(result).slice(0, 2000));
});

test("model-views-images: once the context's images are full, the user's next one is refused with a warning", { timeout: 90_000 }, async () => {
  const w = new World();
  const names = Array.from({ length: 8 }, (_, i) => `big${i}.png`);
  for (const n of names) put(w, n, BIG_PNG);
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", `look at ${names.join(" ")}`], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const user = api.requests[0].messages.at(-1);
    const shown = user.content.filter((b: any) => b.type === "image").length;
    assert.ok(shown >= 1 && shown < names.length, `some but not all attached (${shown})`);
    assert.match(r.stderr, new RegExp(`! .*${names[shown]}.*(context|request)`));
  } finally {
    await api.close();
  }
});
