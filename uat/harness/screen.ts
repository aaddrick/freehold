// A real terminal emulator (xterm.js, headless) to replay what the CLI wrote
// and see what a user's terminal would show: the visible screen and the
// scrollback above it.
import xterm from "@xterm/headless";

export type Screen = { scrollback: string[]; viewport: string[] };

/** Replay `output` on a `rows`×`cols` terminal that already shows `before`. */
export function replay(output: string, o: { rows: number; cols: number; before?: string }): Promise<Screen> {
  const term = new xterm.Terminal({ rows: o.rows, cols: o.cols, scrollback: 10_000, allowProposedApi: true });
  return new Promise((resolve) => {
    term.write((o.before ?? "") + output, () => {
      const b = term.buffer.active;
      const line = (i: number) => b.getLine(i)?.translateToString(true) ?? "";
      const scrollback = Array.from({ length: b.baseY }, (_, i) => line(i));
      const viewport = Array.from({ length: o.rows }, (_, i) => line(b.baseY + i));
      term.dispose();
      resolve({ scrollback, viewport });
    });
  });
}
