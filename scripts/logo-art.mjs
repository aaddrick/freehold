// Renders the freehold logo art to SVG (and the social card to PNG).
//   node scripts/logo-art.mjs
// Writes docs/assets/logo.svg (README), social-card.svg and social-card.png.
// The PNG needs rsvg-convert (brew install librsvg / apt install librsvg2-bin).
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const CASTLE = [
  "▄ ▄ ▄ ▄     ▄ ▄ ▄ ▄     ▄ ▄ ▄ ▄",
  "███████     ███████     ███████",
  "█ ›_  █     █  ≡  █     █  ◔  █",
  "███████▄ ▄ ▄███████▄ ▄ ▄███████",
  "███████████████████████████████",
  "██████████████▀▀▀██████████████",
  "▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀",
];
const LABELS = { row: 7, items: [[1, "shell"], [12, "memory"], [25, "meter"]] };
const WORDMARK = [
  "╭─╮┬─╮╭─╮╭─╮┬ ┬╭─╮┬  ╭┬╮",
  "├┤ ├┬╯├┤ ├┤ ├─┤│ ││   ││",
  "╰  ┴╰─╰─╯╰─╯┴ ┴╰─╯┴─╯─┴╯",
  "▰▰▰▰▰▰▰▰▰▰▰▰▰▰▱▱▱▱▱▱▱▱▱▱",
];

const C = { bg: "#0d1117", border: "#30363d", castle: "#22b8cf", sym: "#facc15", word: "#67e8f9", meterOff: "#30414d", label: "#a0a8b3" };
const W = 12, H = 24; // one terminal cell
const ARMS = { "─": "LR", "│": "UD", "├": "UDR", "┤": "UDL", "┬": "LRD", "┴": "LRU", "╭": "RD", "╮": "LD", "╰": "RU", "╯": "LU" };

/** Art lines, each placed at a cell offset: [{ lines, row, col }]. */
function render(pieces, labels) {
  const out = [];
  for (const { lines, row, col } of pieces) {
    lines.forEach((line, r) => {
      const y = (row + r) * H;
      const chars = [...line];
      // Block characters, merged into runs so adjacent cells don't show seams.
      for (let c = 0; c < chars.length; ) {
        const ch = chars[c];
        if (!"█▄▀".includes(ch) || ch === " ") { c++; continue; }
        let n = 1;
        while (chars[c + n] === ch) n++;
        const x = (col + c) * W;
        const [dy, h] = ch === "█" ? [0, H] : ch === "▄" ? [H / 2, H / 2] : [0, H / 2];
        out.push(`<rect x="${x}" y="${y + dy}" width="${n * W}" height="${h}" fill="${C.castle}"/>`);
        c += n;
      }
      chars.forEach((ch, c) => {
        const x = (col + c) * W, cx = x + W / 2, cy = y + H / 2;
        const arms = ARMS[ch];
        if (arms) {
          const s = `stroke="${C.word}" stroke-width="3" fill="none" stroke-linecap="square"`;
          if (arms.length === 2 && !["LR", "UD"].includes(arms)) {
            const r = W / 2;
            const hx = arms.includes("R") ? x + W : x, vy = arms.includes("D") ? y + H : y;
            const sx = arms.includes("R") ? 1 : -1, sy = arms.includes("D") ? 1 : -1;
            const sweep = sx * sy > 0 ? 0 : 1;
            out.push(`<path d="M${hx},${cy} H${cx + sx * r} A${r},${r} 0 0 ${sweep} ${cx},${cy + sy * r} V${vy}" ${s}/>`);
          } else {
            const d = [...arms].map((a) => ({ L: `M${cx},${cy} H${x}`, R: `M${cx},${cy} H${x + W}`, U: `M${cx},${cy} V${y}`, D: `M${cx},${cy} V${y + H}` })[a]).join(" ");
            out.push(`<path d="${d}" ${s}/>`);
          }
        } else if (ch === "▰" || ch === "▱") {
          const p = [[0.35, 0.32], [1.0, 0.32], [0.65, 0.68], [0.0, 0.68]].map(([a, b]) => `${x + a * W},${y + b * H}`).join(" ");
          out.push(`<polygon points="${p}" fill="${ch === "▰" ? C.castle : C.meterOff}"/>`);
        } else if (ch === "›") {
          out.push(`<polyline points="${x + 0.3 * W},${y + 0.36 * H} ${x + 0.75 * W},${cy} ${x + 0.3 * W},${y + 0.64 * H}" stroke="${C.sym}" stroke-width="2.5" fill="none" stroke-linejoin="round" stroke-linecap="round"/>`);
        } else if (ch === "_") {
          out.push(`<line x1="${x + 0.1 * W}" y1="${y + 0.7 * H}" x2="${x + 0.9 * W}" y2="${y + 0.7 * H}" stroke="${C.sym}" stroke-width="2.5" stroke-linecap="round"/>`);
        } else if (ch === "≡") {
          for (const f of [0.36, 0.5, 0.64]) out.push(`<line x1="${x + 0.1 * W}" y1="${y + f * H}" x2="${x + 0.9 * W}" y2="${y + f * H}" stroke="${C.sym}" stroke-width="2.2" stroke-linecap="round"/>`);
        } else if (ch === "◔") {
          const r = 0.42 * W;
          out.push(`<circle cx="${cx}" cy="${cy}" r="${r}" stroke="${C.sym}" stroke-width="2" fill="none"/>`);
          out.push(`<path d="M${cx},${cy} V${cy - r} A${r},${r} 0 0 1 ${cx + r},${cy} Z" fill="${C.sym}"/>`);
        }
      });
    });
  }
  for (const { row, col, items } of labels) {
    for (const [c, word] of items) {
      out.push(`<text x="${(col + c) * W}" y="${(row + 0.72) * H}" fill="${C.label}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, monospace" font-size="${0.8 * H}" textLength="${word.length * W}">${word}</text>`);
    }
  }
  return out.join("\n    ");
}

function svg({ width, height, cols, rows, scale, pieces, labels, radius }) {
  const tx = (width - cols * W * scale) / 2, ty = (height - rows * H * scale) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="freehold">
  <rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="${radius}" fill="${C.bg}" stroke="${C.border}" stroke-width="2"/>
  <g transform="translate(${tx} ${ty}) scale(${scale})" shape-rendering="geometricPrecision">
    ${render(pieces, labels)}
  </g>
</svg>
`;
}

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), "..", "docs", "assets");
fs.mkdirSync(dir, { recursive: true });

// README: the wordmark below the castle, 31 × 13 cells.
fs.writeFileSync(path.join(dir, "logo.svg"), svg({
  width: 520, height: 400, cols: 31, rows: 13, scale: 1.25, radius: 16,
  pieces: [{ lines: CASTLE, row: 0, col: 0 }, { lines: WORDMARK, row: 9, col: 3 }],
  labels: [{ ...LABELS, col: 0 }],
}));

// Social card: the wordmark beside the castle, 62 × 8 cells, 1280 × 640.
fs.writeFileSync(path.join(dir, "social-card.svg"), svg({
  width: 1280, height: 640, cols: 59, rows: 8, scale: 1.6, radius: 0,
  pieces: [{ lines: CASTLE, row: 0, col: 0 }, { lines: WORDMARK, row: 2, col: 35 }],
  labels: [{ ...LABELS, col: 0 }],
}));
execFileSync("rsvg-convert", ["-w", "1280", "-h", "640", "-o", path.join(dir, "social-card.png"), path.join(dir, "social-card.svg")]);
console.log(`wrote ${dir}/logo.svg, social-card.svg, social-card.png`);
