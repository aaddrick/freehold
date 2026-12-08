// Images named in a prompt: found by path, read, and turned into image blocks.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type ImageMediaType = "image/png" | "image/jpeg" | "image/gif" | "image/webp";

export interface FoundImage {
  /** Absolute path of the file. */
  file: string;
  /** How to show it to the user: relative to the working folder when inside it. */
  shown: string;
  bytes: number;
  mediaType: ImageMediaType;
  data: string;
}

export interface SkippedImage {
  shown: string;
  why: string;
}

/** The Messages API takes images up to 5 MB once base64-encoded. */
export const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);

// An image extension that ends a path: followed by the end, a space, a closing
// quote or bracket, or sentence punctuation.
const EXT = /\.(?:png|jpe?g|gif|webp)(?=$|[\s"'`)\]>,;:!?]|\.(?:\s|$))/gi;

/** What the bytes say the file is, or null when it's none of the four. */
export function sniff(buf: Buffer): ImageMediaType | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 6 && /^GIF8[79]a$/.test(buf.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

/** Turn a pasted path into a file path: quotes, `file://`, `\ ` escapes and `~`. */
function clean(raw: string, cwd: string): string[] {
  let s = raw.replace(/^[\s"'`(<[@]+/, "");
  if (s.startsWith("file://")) {
    try {
      s = decodeURIComponent(s.slice("file://".length));
    } catch {
      return [];
    }
  }
  const forms = new Set([s.replace(/\\(.)/g, "$1"), s]);
  return [...forms].filter(Boolean).map((f) => {
    if (f === "~" || f.startsWith("~/")) f = path.join(os.homedir(), f.slice(1));
    return path.resolve(cwd, f);
  });
}

function isFile(f: string): boolean {
  try {
    return fs.statSync(f).isFile();
  } catch {
    return false;
  }
}

/** Files named in `text` that exist and end in an image extension, in order of appearance. */
export function imagePaths(text: string, cwd: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(EXT)) {
    const end = m.index + m[0].length;
    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    const segment = text.slice(lineStart, end);
    // Try each word boundary as the start, longest first, so unescaped spaces
    // in a path still work; take the first that is a file.
    const starts = [0];
    for (let i = 0; i < segment.length; i++) if (/\s/.test(segment[i]!)) starts.push(i + 1);
    let found: string | null = null;
    for (const s of starts) {
      found = clean(segment.slice(s), cwd).find(isFile) ?? null;
      if (found) break;
    }
    if (found && !out.includes(found)) out.push(found);
  }
  return out;
}

function shownPath(file: string, cwd: string): string {
  const rel = path.relative(cwd, file);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return rel;
  const home = os.homedir();
  return file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Read one image file; a file that can't be sent comes back as `skip` with the reason. */
export function readImage(file: string, cwd: string): { image: FoundImage } | { skip: SkippedImage } {
  const shown = shownPath(file, cwd);
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { skip: { shown, why: "was not found" } };
    if (code === "EISDIR") return { skip: { shown, why: "is a folder" } };
    return { skip: { shown, why: `can't be read (${code ?? (err as Error).message})` } };
  }
  const mediaType = sniff(buf);
  if (!mediaType) return { skip: { shown, why: "is not a PNG, JPEG, GIF or WebP image" } };
  if (buf.length > MAX_IMAGE_BYTES) {
    return { skip: { shown, why: `is too large to send (${formatBytes(buf.length)}; images can be up to ${formatBytes(MAX_IMAGE_BYTES)})` } };
  }
  return { image: { file, shown, bytes: buf.length, mediaType, data: buf.toString("base64") } };
}

/** Read the images named in `text`. Those that can't be sent come back in `skipped` with the reason. */
export function findImages(text: string, cwd: string): { images: FoundImage[]; skipped: SkippedImage[] } {
  return readAll(imagePaths(text, cwd), cwd);
}

/** Read the image files listed one per line (as written to $FREEHOLD_VIEW). Relative paths are from `cwd`. */
export function listedImages(list: string, cwd: string): { images: FoundImage[]; skipped: SkippedImage[] } {
  const files: string[] = [];
  for (let line of list.split("\n")) {
    line = line.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (!line) continue;
    if (line === "~" || line.startsWith("~/")) line = path.join(os.homedir(), line.slice(1));
    const file = path.resolve(cwd, line);
    if (!files.includes(file)) files.push(file);
  }
  return readAll(files, cwd);
}

function readAll(files: string[], cwd: string): { images: FoundImage[]; skipped: SkippedImage[] } {
  const images: FoundImage[] = [];
  const skipped: SkippedImage[] = [];
  for (const file of files) {
    const r = readImage(file, cwd);
    if ("image" in r) images.push(r.image);
    else skipped.push(r.skip);
  }
  return { images, skipped };
}

// What one request can carry: the Messages API takes up to 100 images and
// 32 MB in all; images get 24 MB of it (base64) so the text still fits.
export const MAX_CONTEXT_IMAGES = 100;
export const MAX_CONTEXT_IMAGE_DATA = 24 * 1024 * 1024;

/** How many images, and how much base64, `blocks` hold (tool results included). */
export function imageLoad(blocks: unknown[]): { count: number; data: number } {
  const load = { count: 0, data: 0 };
  const walk = (b: any) => {
    if (b?.type === "image") {
      load.count++;
      load.data += typeof b.source?.data === "string" ? b.source.data.length : 0;
    } else if (b?.type === "tool_result" && Array.isArray(b.content)) {
      b.content.forEach(walk);
    }
  };
  blocks.forEach(walk);
  return load;
}

/** Split `images` into those the context still has room for and those it doesn't. Updates `load`. */
export function admit(images: FoundImage[], load: { count: number; data: number }): { images: FoundImage[]; refused: SkippedImage[] } {
  const ok: FoundImage[] = [];
  const refused: SkippedImage[] = [];
  for (const img of images) {
    if (load.count >= MAX_CONTEXT_IMAGES) {
      refused.push({ shown: img.shown, why: `would be image ${load.count + 1} in the context, and one request can carry ${MAX_CONTEXT_IMAGES}` });
    } else if (load.data + img.data.length > MAX_CONTEXT_IMAGE_DATA) {
      refused.push({ shown: img.shown, why: `would put more than ${formatBytes(MAX_CONTEXT_IMAGE_DATA)} of images in the context, more than one request can carry` });
    } else {
      load.count++;
      load.data += img.data.length;
      ok.push(img);
    }
  }
  return { images: ok, refused };
}
