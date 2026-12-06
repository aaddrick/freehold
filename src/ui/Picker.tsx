import React, { useState } from "react";
import { Box, Text, useInput } from "ink";

export interface PickerOption<T> {
  label: string;
  value: T;
  hint?: string;
}

export interface PickerProps<T> {
  title: string;
  options: PickerOption<T>[];
  initial?: number;
  onSelect: (value: T) => void;
  onCancel: () => void;
  /** Extra keys, e.g. ctrl+d to delete in /resume. Return true if handled. */
  onKey?: (input: string, ctrl: boolean, value: T) => boolean;
  footer?: string;
}

const WINDOW = 10;

export function Picker<T>({ title, options, initial = 0, onSelect, onCancel, onKey, footer }: PickerProps<T>) {
  const [index, setIndex] = useState(Math.max(0, Math.min(initial, options.length - 1)));
  const [filter, setFilter] = useState("");
  const shown = options.filter((o) => o.label.toLowerCase().includes(filter.toLowerCase()));
  const i = Math.min(index, Math.max(0, shown.length - 1));

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) return onCancel();
    if (key.upArrow || (key.ctrl && input === "p")) return setIndex(Math.max(0, i - 1));
    if (key.downArrow || (key.ctrl && input === "n")) return setIndex(Math.min(shown.length - 1, i + 1));
    if (key.return) {
      const o = shown[i];
      if (o) onSelect(o.value);
      return;
    }
    if (key.ctrl && onKey && shown[i] && onKey(input, true, shown[i]!.value)) return;
    if (key.backspace || key.delete) return setFilter((f) => f.slice(0, -1));
    if (input && !key.ctrl && !key.meta && input >= " ") {
      setFilter((f) => f + input);
      setIndex(0);
    }
  });

  const start = Math.max(0, Math.min(i - Math.floor(WINDOW / 2), shown.length - WINDOW));
  const visible = shown.slice(start, start + WINDOW);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1}>
      <Text bold>
        {title}
        {filter ? <Text color="yellow">{`  filter: ${filter}`}</Text> : null}
      </Text>
      {visible.length === 0 ? <Text dimColor>(no matches)</Text> : null}
      {visible.map((o, k) => {
        const selected = start + k === i;
        return (
          <Text key={start + k} color={selected ? "cyan" : undefined}>
            {selected ? "❯ " : "  "}
            {o.label}
            {o.hint ? <Text dimColor>{`  ${o.hint}`}</Text> : null}
          </Text>
        );
      })}
      <Text dimColor>{footer ?? "↑/↓ move · type to filter · Enter select · Esc cancel"}</Text>
    </Box>
  );
}
