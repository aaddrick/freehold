/**
 * Completion for the input: while the line typed starts with `/`, the commands
 * and skills whose name starts with what's typed. Pure — no I/O, no React.
 */

/** A command or skill to offer. `args` means the name takes an argument. */
export interface Completion {
  /** The name without the leading `/`, as it's run: "model". */
  name: string;
  /** A one-line hint, the way /help words it. */
  hint?: string;
  /** A skill rather than a built-in command. */
  skill?: boolean;
  /** Completing adds a space after the name, ready for the argument. */
  args?: boolean;
}

/**
 * The built-in commands, in the order /help lists them. `/jobs kill` and the
 * other sub-commands are reached by typing the argument.
 */
export const COMMANDS: Completion[] = [
  { name: "model", hint: "switch model", args: true },
  { name: "effort", hint: "reasoning effort", args: true },
  { name: "thinking", hint: "toggle thinking text" },
  { name: "context", hint: "open the transcript in $EDITOR" },
  { name: "status", hint: "session, tokens, cost" },
  { name: "usage", hint: "the same as /status" },
  { name: "resume", hint: "pick a past session" },
  { name: "new", hint: "start a new session" },
  { name: "clear", hint: "start a new session" },
  { name: "rename", hint: "rename the session", args: true },
  { name: "copy", hint: "copy the last reply" },
  { name: "export", hint: "write the conversation as Markdown", args: true },
  { name: "diff", hint: "git diff --stat" },
  { name: "jobs", hint: "background jobs" },
  { name: "mcp", hint: "MCP servers and tools" },
  { name: "skills", hint: "list skills" },
  { name: "hooks", hint: "configured hooks" },
  { name: "agents", hint: "agent definitions" },
  { name: "help", hint: "the commands and the keys" },
  { name: "quit", hint: "quit" },
  { name: "exit", hint: "quit" },
];

/** How many matches are listed under the input at once. */
export const LISTED = 8;

/**
 * The word being completed, or null when the cursor isn't in one: everything
 * before the cursor must be `/` plus a single word, so a `/` in the middle of a
 * message is left alone. The word stops at the first space, so the space Tab
 * adds after a completed name isn't part of it — what follows is the argument.
 */
export function completingWord(text: string, cursor: number): string | null {
  const before = text.slice(0, cursor);
  if (before.includes("\n") || !before.startsWith("/")) return null;
  const rest = before.slice(1);
  const gap = rest.search(/\s/);
  if (gap !== -1 && rest.slice(gap).trim() !== "") return null; // an argument is under way
  return rest.slice(0, gap === -1 ? rest.length : gap);
}

/**
 * What to offer for `word`: the names that start with it, the one that's typed
 * in full first, and Tab cycling back to the first from the last.
 */
export function complete(word: string | null, commands: Completion[]): Completion[] {
  if (word === null) return [];
  const hits = commands.filter((c) => !word || c.name.startsWith(word));
  hits.sort((a, b) => Number(b.name === word) - Number(a.name === word) || a.name.localeCompare(b.name));
  const exact = hits.findIndex((c) => c.name === word);
  return exact > 0 ? [...hits.slice(exact), ...hits.slice(0, exact)] : hits;
}

/**
 * The input after Tab fills in `hit` for the `word` typed after the input's
 * `/`, keeping what's typed from `cursor` on. A name that takes an argument gets
 * a space after it, for the argument to be typed next. Null when `hit` isn't a
 * match for the word.
 */
export function fill(text: string, cursor: number, word: string, hit: Completion): { text: string; cursor: number } | null {
  if (!hit.name.startsWith(word)) return null;
  const next = `/${hit.name}${hit.args ? " " : ""}`;
  return { text: next + text.slice(cursor), cursor: next.length };
}
