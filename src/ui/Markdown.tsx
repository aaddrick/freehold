import React from "react";
import { Box, Text } from "ink";

/** Render inline `code`, **bold** and *italic* spans. */
function Inline({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith("`")) parts.push(<Text key={k++} color="cyan">{tok.slice(1, -1)}</Text>);
    else if (tok.startsWith("**")) parts.push(<Text key={k++} bold>{tok.slice(2, -2)}</Text>);
    else parts.push(<Text key={k++} italic>{tok.slice(1, -1)}</Text>);
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <Text>{parts}</Text>;
}

/** A small, line-oriented Markdown renderer: enough for agent replies. */
export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\s+$/, "").split("\n");
  const out: React.ReactNode[] = [];
  let inCode = false;
  let lang = "";
  lines.forEach((line, i) => {
    const fence = line.match(/^\s*```(\S*)/);
    if (fence) {
      inCode = !inCode;
      lang = inCode ? fence[1] ?? "" : "";
      if (inCode && lang) out.push(<Text key={i} dimColor>{`  ${lang}`}</Text>);
      return;
    }
    if (inCode) {
      out.push(<Text key={i} color="yellow">{`  ${line}`}</Text>);
      return;
    }
    const h = line.match(/^(#{1,6})\s+(.*)/);
    if (h) {
      out.push(<Text key={i} bold underline={h[1]!.length === 1}>{h[2]}</Text>);
      return;
    }
    const li = line.match(/^(\s*)([-*+]|\d+\.)\s+(.*)/);
    if (li) {
      const bullet = /\d/.test(li[2]!) ? li[2] : "•";
      out.push(
        <Text key={i}>
          {li[1]}
          <Text color="gray">{bullet} </Text>
          <Inline text={li[3]!} />
        </Text>,
      );
      return;
    }
    if (/^\s*>/.test(line)) {
      out.push(<Text key={i} dimColor italic>{`│ ${line.replace(/^\s*>\s?/, "")}`}</Text>);
      return;
    }
    if (/^\s*(---|\*\*\*)\s*$/.test(line)) {
      out.push(<Text key={i} dimColor>{"─".repeat(40)}</Text>);
      return;
    }
    out.push(<Inline key={i} text={line} />);
  });
  return <Box flexDirection="column">{out}</Box>;
}
