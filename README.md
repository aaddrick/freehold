# freehold

A terminal coding agent in the style of Microsoft Research's
[FreeHand](https://microsoft.github.io/FreeHand/). It is built on
[Ink](https://github.com/vadimdemedes/ink), the React-for-the-terminal library
Claude Code's UI uses, and it talks to Claude through the Anthropic TypeScript SDK.

It follows FreeHand's idea: give the model **a shell, its own memory, and a
meter**, and let it decide everything else.

- **Shell.** There is one `bash` tool with `command`, `description` (the title
  shown to you) and an optional `timeout_s` (default 120 s). Each command runs
  in its own process group, so Esc or a timeout kills the whole tree. Jobs the
  model detaches with `&` or `nohup` don't hold the turn open.
- **Memory.** The model's whole context is
  `~/.freehold/sessions/<id>/transcript.json`, and the system prompt tells the
  model where it is. The model can prune or summarize it with the shell, and
  edits take effect on its next step. The harness never compacts it. Before each
  request the harness re-reads the file. It repairs `tool_use`/`tool_result`
  pairing, rejects invalid JSON (and tells the model so), and shows
  "✎ The model edited its context".
- **Meter.** After every step the model sees
  `<meter>context … · session … in (…% cached) / … out · cost $… · elapsed …</meter>`.

## Run

```sh
npm install
ant auth login        # or: export ANTHROPIC_API_KEY=...
npm run dev           # interactive TUI in the current folder
npm run demo          # the TUI against a scripted fake model: no API key, no cost
npm test
npm run build && node dist/cli.js --help
```

```
freehold                      new session here
freehold -c / --resume ID     continue
freehold -p "task" [--json]   headless (activity on stderr, reply on stdout; JSONL with --json)
git diff | freehold -p -      task from stdin
freehold sessions [--all]
```

Headless exit codes: 0 ok, 1 error or limit, 2 could not start, 130 interrupted.

## Keys and commands

`Enter` sends. While the model is working, your message is delivered after its
next tool result. `Alt+Enter`/`Ctrl-J` adds a newline. `↑/↓` moves through
history; `↑` on an empty input while working takes back a queued message.
`Ctrl-R` searches history. `Esc`/`Ctrl-C` stops the turn and keeps the partial
text; `Esc Esc` clears the input. `Ctrl-O` shows the full output of the running
or last command. `Ctrl-G` edits the input in `$EDITOR`. `Alt-P` switches model.
`Ctrl-L` redraws. `Ctrl-D` quits. `?` lists all of this.

`!cmd` runs a command and shares its output with the model; `!!cmd` runs it
without sharing. Slash commands: `/model`, `/effort`, `/thinking`, `/context`
(opens the transcript in `$EDITOR`), `/status`, `/resume` (`Ctrl-A` all
folders, `Ctrl-D` moves a session to `~/.freehold/trash`), `/new`, `/rename`,
`/copy`, `/export`, `/diff`, `/help`, `/quit`. An unknown `/word` is never sent
to the model.

## Config

Optional: `~/.freehold/config.json` (or `$FREEHOLD_HOME`). Defaults are in
`src/config.ts`: `model` (`claude-opus-5-5`), `reasoning_effort` (`high`),
`bash_timeout_s`, `tool_output_max_chars`, `max_tokens`, `max_turns`,
`max_cost_usd`, `show_thinking`, `notify` (`bell` after turns over 30 s, or
`off`), and `fallbacks`. AGENTS.md files are read from `~/.freehold/AGENTS.md`
and from the repo root down to the current folder (CLAUDE.md where a folder
has none), then sent with the first message.

## Notes

- **Thinking and self-edits.** Claude's thinking blocks are bound to the exact
  history that produced them. Replaying them after the transcript was edited is
  rejected with a 400 on enforced accounts. So when the model edits its
  transcript, the harness drops the thinking blocks from history once; text and
  tool calls are kept. When nothing is edited, history stays append-only and
  the prompt cache stays warm.
- **Refusal fallback** is on (`fallbacks: "default"`, beta
  `server-side-fallback-2026-07-01`). If the model declines for policy reasons,
  the API retries on its default fallback model. Set `"fallbacks": false` to
  turn it off.
- **Not implemented** from FreeHand: other providers (OpenAI and friends), MCP,
  skills and command files, hooks, file snapshots and `/undo`, `/fork`, image
  paste, the web UI, vim mode, and Ctrl-F find. Scrolling uses your terminal's
  own scrollback.
