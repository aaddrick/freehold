import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAX_IMAGE_BYTES, findImages, imagePaths, sniff } from "../src/images.js";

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
