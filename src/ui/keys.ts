/**
 * Detects a key pressed twice within `windowMs` (Ctrl-C Ctrl-C to quit).
 * `press` returns true on the second press of a pair.
 */
export class DoublePress {
  private last = 0;
  constructor(readonly windowMs = 1500) {}

  press(now = Date.now()): boolean {
    if (this.last && now - this.last <= this.windowMs) {
      this.last = 0;
      return true;
    }
    this.last = now;
    return false;
  }

  reset(): void {
    this.last = 0;
  }
}

/** Ink's description of a key press (its `Key`, kept structural here). */
export type KeyFlags = { ctrl: boolean; meta: boolean } & Record<string, unknown>;

// Ctrl-A..Ctrl-Z as bytes, except the ones Ink already splits out (Backspace
// 0x08, Ctrl-C 0x03) and the ones that are text in typed input (Tab, newline,
// carriage return, which the input handler treats as Enter).
const CTRL_BYTE = /[\x01\x02\x04-\x07\x0b\x0c\x0e-\x1a]/;

/**
 * One read from the terminal can carry several keys. Ink passes a plain chunk
 * like "\x02b" (Ctrl-B, then b) through as text, so split it: each Ctrl byte
 * becomes its own Ctrl key, and the text around it stays text.
 */
export function splitCtrlKeys<K extends KeyFlags>(input: string, key: K): Array<[string, K]> {
  if (input.length < 2 || key.ctrl || key.meta || !CTRL_BYTE.test(input)) return [[input, key]];
  const keys: Array<[string, K]> = [];
  let text = "";
  for (const ch of input) {
    if (!CTRL_BYTE.test(ch)) {
      text += ch;
      continue;
    }
    if (text) keys.push([text, key]);
    text = "";
    keys.push([String.fromCharCode(ch.charCodeAt(0) + 96), { ...key, ctrl: true }]);
  }
  if (text) keys.push([text, key]);
  return keys;
}
