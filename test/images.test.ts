import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_CONTEXT_IMAGES, MAX_CONTEXT_IMAGE_DATA, MAX_IMAGE_BYTES, admit, findImages, imageLoad, imagePaths, listedImages, sniff } from "../src/images.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

function dir(files: Record<string, Buffer | string>): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "fh-img-")));
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
    fs.writeFileSync(path.join(d, f), c);
  }
  return d;
}

test("imagePaths: sentence punctuation, brackets and backticks around a path", () => {
  const d = dir({ "a.png": PNG, "b.PNG": PNG, "c.jpeg": PNG });
  assert.deepEqual(imagePaths("see a.png. Then (b.PNG), and `c.jpeg`?", d), ["a.png", "b.PNG", "c.jpeg"].map((f) => path.join(d, f)));
});

test("imagePaths: unescaped spaces, file:// URLs and @ prefixes", () => {
  const d = dir({ "My Shots/Screen Shot.png": PNG, "x y.gif": PNG });
  const shot = path.join(d, "My Shots/Screen Shot.png");
  assert.deepEqual(imagePaths(`look at ${shot} now`, d), [shot]);
  assert.deepEqual(imagePaths(`file://${encodeURI(shot)}`, d), [shot]);
  assert.deepEqual(imagePaths("and @x y.gif", d), [path.join(d, "x y.gif")]);
});

test("imagePaths: each file once, missing files and other extensions ignored", () => {
  const d = dir({ "a.png": PNG, "a.pngx": PNG, "doc.pdf": "x" });
  assert.deepEqual(imagePaths("a.png a.png ./a.png a.pngx doc.pdf gone.png", d), [path.join(d, "a.png")]);
});

test("imagePaths: a path doesn't reach across lines", () => {
  const d = dir({ "line\nbreak.png": PNG, "break.png": PNG });
  assert.deepEqual(imagePaths("line\nbreak.png", d), [path.join(d, "break.png")]);
});

test("sniff: the bytes decide the type, not the name", () => {
  assert.equal(sniff(PNG), "image/png");
  assert.equal(sniff(Buffer.from("GIF87a...")), "image/gif");
  assert.equal(sniff(Buffer.from("plain text")), null);
  const d = dir({ "really-png.jpg": PNG });
  assert.equal(findImages("really-png.jpg", d).images[0]?.mediaType, "image/png");
});

test("findImages: the size limit is the API's 5 MB after base64", () => {
  const d = dir({ "ok.png": Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(MAX_IMAGE_BYTES - 8)]), "big.png": Buffer.concat([PNG.subarray(0, 8), Buffer.alloc(MAX_IMAGE_BYTES - 7)]) });
  const r = findImages("ok.png big.png", d);
  assert.deepEqual(r.images.map((i) => i.shown), ["ok.png"]);
  assert.ok(r.images[0]!.data.length <= 5 * 1024 * 1024);
  assert.deepEqual(r.skipped.map((s) => s.shown), ["big.png"]);
  assert.match(r.skipped[0]!.why, /too large/);
});

test("listedImages: one path per line, quotes and blank lines allowed, each file once", () => {
  const d = dir({ "a b.png": PNG, "sub/c.gif": Buffer.from("GIF89a...") });
  const r = listedImages(`"a b.png"\n\n  sub/c.gif  \n${path.join(d, "sub/c.gif")}\nmissing.png\n`, d);
  assert.deepEqual(r.images.map((i) => i.shown), ["a b.png", "sub/c.gif"]);
  assert.deepEqual(r.skipped, [{ shown: "missing.png", why: "was not found" }]);
});

test("imageLoad: counts images in messages and inside tool results", () => {
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "abcd" } };
  assert.deepEqual(imageLoad([{ type: "text", text: "x" }, img, { type: "tool_result", content: [img, { type: "text", text: "y" }] }]), { count: 2, data: 8 });
});

test("admit: refuses images past the count or the data a request can carry", () => {
  const d = dir({ "a.png": PNG });
  const one = findImages("a.png", d).images[0]!;
  const full = admit([one], { count: MAX_CONTEXT_IMAGES, data: 0 });
  assert.equal(full.images.length, 0);
  assert.match(full.refused[0]!.why, /one request can carry 100/);
  const heavy = admit([one, one], { count: 0, data: MAX_CONTEXT_IMAGE_DATA - one.data.length });
  assert.equal(heavy.images.length, 1);
  assert.match(heavy.refused[0]!.why, /more than 24\.0 MB of images/);
});
