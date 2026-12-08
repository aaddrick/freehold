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

/** Read the images named in `text`. Those that can't be sent come back in `skipped` with the reason. */
export function findImages(text: string, cwd: string): { images: FoundImage[]; skipped: SkippedImage[] } {
  const images: FoundImage[] = [];
  const skipped: SkippedImage[] = [];
  for (const file of imagePaths(text, cwd)) {
    const shown = shownPath(file, cwd);
    let buf: Buffer;
    try {
      buf = fs.readFileSync(file);
    } catch (err) {
      skipped.push({ shown, why: `can't be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})` });
      continue;
    }
    const mediaType = sniff(buf);
    if (!mediaType) {
      skipped.push({ shown, why: "is not a PNG, JPEG, GIF or WebP image" });
      continue;
    }
    if (buf.length > MAX_IMAGE_BYTES) {
      skipped.push({ shown, why: `is too large to send (${formatBytes(buf.length)}; images can be up to ${formatBytes(MAX_IMAGE_BYTES)})` });
      continue;
    }
    images.push({ file, shown, bytes: buf.length, mediaType, data: buf.toString("base64") });
  }
  return { images, skipped };
}
