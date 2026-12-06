/** A tiny multi-line text buffer with an emacs-ish cursor model. Pure. */
export interface EditorState {
  text: string;
  cursor: number; // offset into text
}

export const empty: EditorState = { text: "", cursor: 0 };

export function insert(s: EditorState, str: string): EditorState {
  return { text: s.text.slice(0, s.cursor) + str + s.text.slice(s.cursor), cursor: s.cursor + str.length };
}

export function backspace(s: EditorState): EditorState {
  if (s.cursor === 0) return s;
  return { text: s.text.slice(0, s.cursor - 1) + s.text.slice(s.cursor), cursor: s.cursor - 1 };
}

export function del(s: EditorState): EditorState {
  if (s.cursor >= s.text.length) return s;
  return { text: s.text.slice(0, s.cursor) + s.text.slice(s.cursor + 1), cursor: s.cursor };
}

export function left(s: EditorState): EditorState {
  return { ...s, cursor: Math.max(0, s.cursor - 1) };
}

export function right(s: EditorState): EditorState {
  return { ...s, cursor: Math.min(s.text.length, s.cursor + 1) };
}

function lineStart(s: EditorState): number {
  return s.text.lastIndexOf("\n", s.cursor - 1) + 1;
}

function lineEnd(s: EditorState): number {
  const i = s.text.indexOf("\n", s.cursor);
  return i === -1 ? s.text.length : i;
}

export function home(s: EditorState): EditorState {
  return { ...s, cursor: lineStart(s) };
}

export function end(s: EditorState): EditorState {
  return { ...s, cursor: lineEnd(s) };
}

/** Ctrl-U: delete to start of line. */
export function killLineBack(s: EditorState): EditorState {
  const st = lineStart(s);
  return { text: s.text.slice(0, st) + s.text.slice(s.cursor), cursor: st };
}

/** Ctrl-K: delete to end of line. */
export function killLineFwd(s: EditorState): EditorState {
  return { text: s.text.slice(0, s.cursor) + s.text.slice(lineEnd(s)), cursor: s.cursor };
}

/** Ctrl-W / Alt-Backspace: delete the word before the cursor. */
export function killWordBack(s: EditorState): EditorState {
  let i = s.cursor;
  while (i > 0 && /\s/.test(s.text[i - 1]!)) i--;
  while (i > 0 && !/\s/.test(s.text[i - 1]!)) i--;
  return { text: s.text.slice(0, i) + s.text.slice(s.cursor), cursor: i };
}

export function wordLeft(s: EditorState): EditorState {
  let i = s.cursor;
  while (i > 0 && /\W/.test(s.text[i - 1]!)) i--;
  while (i > 0 && /\w/.test(s.text[i - 1]!)) i--;
  return { ...s, cursor: i };
}

export function wordRight(s: EditorState): EditorState {
  let i = s.cursor;
  const n = s.text.length;
  while (i < n && /\W/.test(s.text[i]!)) i++;
  while (i < n && /\w/.test(s.text[i]!)) i++;
  return { ...s, cursor: i };
}

export function onFirstLine(s: EditorState): boolean {
  return !s.text.slice(0, s.cursor).includes("\n");
}

export function onLastLine(s: EditorState): boolean {
  return !s.text.slice(s.cursor).includes("\n");
}

/** Move the cursor one line up/down, keeping the column where possible. */
export function vertical(s: EditorState, dir: -1 | 1): EditorState {
  const st = lineStart(s);
  const col = s.cursor - st;
  if (dir === -1) {
    if (st === 0) return s;
    const prevEnd = st - 1;
    const prevStart = s.text.lastIndexOf("\n", prevEnd - 1) + 1;
    return { ...s, cursor: Math.min(prevStart + col, prevEnd) };
  }
  const en = lineEnd(s);
  if (en >= s.text.length) return s;
  const nextStart = en + 1;
  const nextEnd = s.text.indexOf("\n", nextStart);
  const ne = nextEnd === -1 ? s.text.length : nextEnd;
  return { ...s, cursor: Math.min(nextStart + col, ne) };
}

export function fromText(text: string): EditorState {
  return { text, cursor: text.length };
}
