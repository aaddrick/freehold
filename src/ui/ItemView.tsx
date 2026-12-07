import React from "react";
import { Box, Text, useStdout } from "ink";
import { Markdown } from "./Markdown.js";
import { lastLines, type Item, type ToolCall } from "./items.js";

export function ToolGroup({ calls, live }: { calls: ToolCall[]; live?: boolean }) {
  const n = calls.length;
  const failed = calls.filter((c) => c.failed).length;
  const summary = `${live ? "Running" : "Ran"} ${n} shell command${n === 1 ? "" : "s"}${failed ? `, ${failed} failed` : ""}`;
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text color={failed ? "red" : "green"}>
        {"● "}
        <Text color="white">{summary}</Text>
      </Text>
      {calls.map((c) => (
        <Box key={c.id} flexDirection="column" paddingLeft={2}>
          <Text>
            <Text color={c.failed ? "red" : "gray"}>{c.failed ? "✗ " : "✓ "}</Text>
            <Text dimColor={!c.failed}>{c.description}</Text>
            {c.failed ? <Text color="red">{` · ${c.status}`}</Text> : c.status.startsWith("background") ? <Text color="cyan">{` · ${c.status}`}</Text> : null}
          </Text>
          {c.failed && c.output.trim() ? (
            <Box paddingLeft={2} flexDirection="column">
              <Text dimColor>{`$ ${c.command.split("\n")[0]}`}</Text>
              <Text color="red" dimColor>
                {lastLines(c.output, 6)}
              </Text>
            </Box>
          ) : null}
        </Box>
      ))}
    </Box>
  );
}

/** The name as a pill, `◖ freehold ◗`; plain "freehold" when the terminal has no color (NO_COLOR, TERM=dumb). */
function Logo() {
  const { stdout } = useStdout();
  if (!(stdout as Partial<NodeJS.WriteStream>).hasColors?.()) return <Text>freehold</Text>;
  return (
    <Text>
      <Text color="cyan">◖</Text>
      <Text color="black" backgroundColor="cyan" bold>
        {" freehold "}
      </Text>
      <Text color="cyan">◗</Text>
    </Text>
  );
}

export function ItemView({ item }: { item: Item }) {
  switch (item.kind) {
    case "banner":
      return (
        <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
          <Text>
            <Logo /> · {item.head}
          </Text>
          <Text>{item.text}</Text>
        </Box>
      );
    case "user":
      return (
        <Box marginTop={1}>
          <Text color="cyan" bold>
            {"› "}
          </Text>
          <Text>
            {item.text}
            {item.queued ? <Text dimColor>{"  (queued for the next step)"}</Text> : null}
          </Text>
        </Box>
      );
    case "assistant":
      return (
        <Box marginTop={1} flexDirection="row">
          <Text color="magenta">{"◆ "}</Text>
          <Box flexDirection="column" flexShrink={1}>
            <Markdown text={item.text} />
          </Box>
        </Box>
      );
    case "thinking":
      return (
        <Box marginTop={1} paddingLeft={2}>
          <Text dimColor italic>
            {item.text.trim()}
          </Text>
        </Box>
      );
    case "tools":
      return <ToolGroup calls={item.calls} />;
    case "notice":
      return (
        <Box marginTop={1}>
          <Text color={item.level === "error" ? "red" : item.level === "warn" ? "yellow" : "gray"}>
            {item.level === "error" ? "✗ " : item.level === "warn" ? "! " : "· "}
            {item.text}
          </Text>
        </Box>
      );
    case "context_edit":
      return (
        <Box marginTop={1}>
          <Text color="blue">{`✎ The model edited its context (${item.note})`}</Text>
        </Box>
      );
    case "shell":
      return (
        <Box marginTop={1} flexDirection="column">
          <Text color="yellow">
            {`${item.shared ? "!" : "!!"} ${item.command}`}
            <Text dimColor>
              {item.shared ? "  (shared with the model)" : "  (not shared)"}
              {item.exitCode ? `  exit ${item.exitCode}` : ""}
            </Text>
          </Text>
          {item.output.trim() ? <Text dimColor>{lastLines(item.output, 40)}</Text> : null}
        </Box>
      );
  }
}
