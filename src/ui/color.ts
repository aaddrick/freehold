// NO_COLOR (https://no-color.org): when it's set to a non-empty value, draw no
// color anywhere. Styles that aren't color (bold, dim, italic, inverse, the
// cursor) stay. Rather than threading a flag through every component, the
// TUI's output stream drops color from the SGR escapes on their way out, which
// also covers color in tool and shell output.

/** True when NO_COLOR asks for no color (set and not empty). */
export function noColor(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env.NO_COLOR;
}

/** Whether SGR parameter `p` at `ps[i]` sets a color; returns how many parameters it spans, or 0. */
function colorSpan(ps: string[], i: number): number {
  const p = Number(ps[i]);
  if ((p >= 30 && p <= 37) || p === 39 || (p >= 40 && p <= 47) || p === 49 || (p >= 90 && p <= 97) || (p >= 100 && p <= 107) || p === 59) return 1;
  if (p === 38 || p === 48 || p === 58) {
    const mode = Number(ps[i + 1]);
    return mode === 5 ? 3 : mode === 2 ? 5 : 2;
  }
  return 0;
}

/** `s` with color dropped from its SGR escapes; other styles are kept. */
export function stripColor(s: string): string {
  return s.replace(/\x1b\[([0-9;:]*)m/g, (all, params: string) => {
    if (params === "") return all; // reset
    const groups = params.split(";");
    const kept: string[] = [];
    for (let i = 0; i < groups.length; ) {
      const g = groups[i]!;
      // The colon form (38:2::r:g:b) carries its arguments in one group.
      const n = g.includes(":") ? (colorSpan(g.split(":"), 0) ? 1 : 0) : colorSpan(groups, i);
      if (n) i += n;
      else kept.push(groups[i++]!);
    }
    return kept.length ? `\x1b[${kept.join(";")}m` : "";
  });
}

/** `stream`, with color dropped from everything written to it. */
export function colorless<T extends NodeJS.WriteStream>(stream: T): T {
  const write = (chunk: unknown, ...rest: unknown[]): boolean =>
    Reflect.apply(stream.write, stream, [typeof chunk === "string" ? stripColor(chunk) : chunk, ...rest]);
  return new Proxy(stream, {
    get(target, prop) {
      if (prop === "write") return write;
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
