// Images named in a prompt: sent to the model as images, headless, in the TUI,
// queued, and through other providers. The TUI tests skip without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, fakeOpenAI, noPty as skip, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** A real 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
/** Bytes that start like a JPEG. */
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("a jpeg body")]);

const say = (text: string): Block[] => [{ type: "text", text }];

/** Write binary content to a file in the project folder (or an absolute path). */
function put(w: World, file: string, content: Buffer): string {
  const full = path.resolve(w.cwd, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

/** The image blocks in the last user message of a Messages API request. */
function imagesIn(req: any): any[] {
  const user = [...req.messages].reverse().find((m: any) => m.role === "user");
  return Array.isArray(user?.content) ? user.content.filter((b: any) => b.type === "image") : [];
}

/** The text the user's last message carried. */
const textIn = (req: any) => JSON.stringify([...req.messages].reverse().find((m: any) => m.role === "user"));

async function headless(w: World, prompt: string, o: { input?: string } = {}) {
  const api = await fakeApi(() => say("i see it"));
  try {
    const r = await w.run(["-p", prompt], { env: { ANTHROPIC_BASE_URL: api.url }, input: o.input });
    return { r, requests: api.requests };
  } finally {
    await api.close();
  }
}

test("prompt-images: an image named by relative and absolute path is sent with the prompt", { timeout: 60_000 }, async () => {
  const w = new World();
  put(w, "shots/a.png", PNG);
  const abs = put(w, "b.jpg", JPEG);
  const { r, requests } = await headless(w, `compare shots/a.png with ${abs}, please`);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), "i see it");
  const images = imagesIn(requests[0]);
  assert.equal(images.length, 2, textIn(requests[0]).slice(0, 2000));
  assert.deepEqual(images[0].source, { type: "base64", media_type: "image/png", data: PNG.toString("base64") });
  assert.deepEqual(images[1].source, { type: "base64", media_type: "image/jpeg", data: JPEG.toString("base64") });
  assert.match(textIn(requests[0]), /compare shots\/a\.png with .*b\.jpg, please/, "the text goes as typed");
  assert.match(r.stderr, /attached image shots\/a\.png/);
  assert.match(r.stderr, /attached image b\.jpg/);
});

test("prompt-images: paths pasted with quotes, escaped spaces or ~ are found", { timeout: 60_000 }, async () => {
  const w = new World();
  const spaced = put(w, "my shots/Screen Shot 1.png", PNG);
  put(w, "quoted one.gif", Buffer.from("GIF89a and the rest"));
  fs.mkdirSync(path.join(w.home, "Desktop"), { recursive: true });
  fs.writeFileSync(path.join(w.home, "Desktop", "home.webp"), Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 ")]));
  const escaped = spaced.replace(/ /g, "\\ ");
  const { r, requests } = await headless(w, `look at ${escaped} and 'quoted one.gif' and ~/Desktop/home.webp`);
  assert.equal(r.code, 0, r.stderr);
  const types = imagesIn(requests[0]).map((b) => b.source.media_type);
  assert.deepEqual(types, ["image/png", "image/gif", "image/webp"], r.stderr);
});

test("prompt-images: a task read from stdin attaches the images it names", { timeout: 60_000 }, async () => {
  const w = new World();
  put(w, "diagram.png", PNG);
  const { r, requests } = await headless(w, "-", { input: "explain diagram.png\n" });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(imagesIn(requests[0]).length, 1);
});

test("prompt-images: an image that doesn't exist stays text, without a warning", { timeout: 60_000 }, async () => {
  const w = new World();
  const { r, requests } = await headless(w, "draw a logo and save it as logo.png");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(imagesIn(requests[0]).length, 0);
  assert.match(textIn(requests[0]), /save it as logo\.png/);
  assert.doesNotMatch(r.stderr, /logo\.png/);
});

test("prompt-images: a file too large or not really an image is not sent, with a warning", { timeout: 60_000 }, async () => {
  const w = new World();
  put(w, "huge.png", Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(6 * 1024 * 1024)]));
  w.write("notes.png", "this is text, not a picture");
  const { r, requests } = await headless(w, "check huge.png and notes.png");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(requests.length, 1, "the prompt still goes");
  assert.equal(imagesIn(requests[0]).length, 0);
  assert.match(textIn(requests[0]), /check huge\.png and notes\.png/);
  assert.match(r.stderr, /! .*huge\.png.*too large/);
  assert.match(r.stderr, /! .*notes\.png.*not a PNG, JPEG, GIF or WebP image/);
});

test("prompt-images: other providers are sent the image too", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => say("wrong provider"));
  const oa = await fakeOpenAI(() => say("i see it"));
  const w = new World();
  w.configure({ providers: { local: { base_url: oa.url } } });
  put(w, "a.png", PNG);
  try {
    const r = await w.run(["-p", "what is in a.png", "-m", "local/vision"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const user = oa.requests[0].messages.filter((m: any) => m.role === "user").at(-1);
    const urls = (Array.isArray(user.content) ? user.content : []).filter((p: any) => p.type === "image_url").map((p: any) => p.image_url.url);
    assert.deepEqual(urls, [`data:image/png;base64,${PNG.toString("base64")}`], JSON.stringify(user).slice(0, 2000));
  } finally {
    await api.close();
    await oa.close();
  }
});

test("prompt-images: an image named at the TUI prompt is sent and shown as attached", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  put(w, "screen.png", PNG);
  const api = await fakeApi(() => say("a tiny picture"));
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("what is in screen.png");
    await t.waitFor("the reply", () => t.text().includes("a tiny picture"));
    assert.match(t.text(), /attached image screen\.png/);
    assert.equal(imagesIn(api.requests[0]).length, 1);
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});

test("prompt-images: an image in a message queued while working is delivered with it", { skip, timeout: 90_000 }, async () => {
  const w = new World();
  put(w, "later.png", PNG);
  let n = 0;
  const api = await fakeApi((req) =>
    n++ === 0
      ? [{ type: "tool_use", id: `t${req.messages.length}`, name: "bash", input: { command: "while [ ! -f release ]; do sleep 0.1; done", description: "waiting for release" } }]
      : say("got the picture"),
  );
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("start working");
    await t.waitFor("the command running", () => t.frame().includes("waiting for release"));
    await t.submit("also look at later.png");
    await t.waitFor("the queued line", () => t.frame().includes("1 message queued"));
    w.write("release", "");
    await t.waitFor("the reply", () => t.text().includes("got the picture"));
    const last = api.requests[1].messages.at(-1);
    assert.ok(last.content.some((b: any) => b.type === "tool_result"), "delivered with the tool result");
    assert.equal(imagesIn(api.requests[1]).length, 1, JSON.stringify(last).slice(0, 2000));
    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
