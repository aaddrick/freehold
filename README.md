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
- **Background jobs.** With `run_in_background: true` the call returns at once
  with a job id, the log file (`~/.freehold/sessions/<id>/jobs/<n>.log`,
  stdout and stderr) and the process group id. The model checks on the job with
  `tail` and stops it with `kill -TERM -PGID`. When a job ends, the model gets
  a note with its exit code, run time and last lines, along with its next tool
  result or your next message. A job that ends while the model is idle does not
  start a turn. `Ctrl-B` moves the running command to the background, and the
  model gets the same result. The footer shows how many are running. Jobs are
  killed when freehold exits, on `/new` or `/resume`, and when a headless
  run's final turn ends (it says so on stderr). In a headless run, a model
  that stops with jobs still running is reminded once, and can wait for them
  before its final reply.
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
npm run test:tui      # drives the real TUI in a pseudo-terminal (needs python3)
npm run build && node dist/cli.js --help
```

`npm run test:tui` runs the CLI in a pty through a small python3 helper
(`test/fixtures/run-in-pty.py`, no native modules) and checks what you'd see:
Ctrl-C clearing the input and quitting, the MCP startup display with fast,
slow and failing servers, and Ctrl-C during MCP startup. It makes no network
calls and skips itself when python3 is missing. CI
(`.github/workflows/ci.yml`) runs typecheck, both test suites and the build on
Ubuntu and macOS with Node 22 and 24.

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
text; `Ctrl-C` on an idle prompt clears the input, and `Ctrl-C` twice within
1.5 s quits. `Esc Esc` clears the input. `Ctrl-O` shows the full output of the running
or last command. `Ctrl-G` edits the input in `$EDITOR`. `Alt-P` switches model.
`Ctrl-B` moves the running command to the background (otherwise it moves the
cursor left). `Ctrl-L` redraws. `Ctrl-D` quits. `?` lists all of this.

`!cmd` runs a command and shares its output with the model; `!!cmd` runs it
without sharing. Slash commands: `/model`, `/effort`, `/thinking`, `/context`
(opens the transcript in `$EDITOR`), `/status`, `/resume` (`Ctrl-A` all
folders, `Ctrl-D` moves a session to `~/.freehold/trash`), `/new`, `/rename`,
`/copy`, `/export`, `/diff`, `/jobs` (background jobs and their status;
`/jobs kill ID` or `/jobs kill all` sends SIGTERM to the process group, then SIGKILL after 3 s), `/mcp`, `/skills`, `/hooks`, `/help`, `/quit`.
`/<skill> [args]` runs a skill. An unknown `/word` is never sent to the model.

## Config

Optional: `~/.freehold/config.json` (or `$FREEHOLD_HOME`). Defaults are in
`src/config.ts`: `model` (`claude-opus-5-5`), `reasoning_effort` (`high`),
`bash_timeout_s`, `tool_output_max_chars`, `max_tokens`, `max_turns`,
`max_cost_usd`, `max_agent_depth`, `show_thinking`, `notify` (`bell` after turns over 30 s, or
`off`), and `fallbacks`. AGENTS.md files are read from `~/.freehold/AGENTS.md`
and from the repo root down to the current folder (CLAUDE.md where a folder
has none), then sent with the first message.

### MCP servers

```json
{
  "mcp_servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
                "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "type": "http", "url": "https://example.com/mcp",
                "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
  }
}
```

Servers start once, when freehold starts (`--no-mcp` skips them). Each one
gets 20 s; a failure's reason includes the last thing the server printed to
stderr. In the TUI they connect in the background: the session opens at once,
a line under the footer shows progress (`MCP 1/2 · slow starting… 3.1s`), and
`/mcp` has the per-server details. When all have settled you get a summary
(with any failures and warnings) in the scrollback. You can type right away.
Your first message waits for servers still starting ("Waiting for MCP servers:
…"); `Esc`/`Ctrl-C` skips them, and they're left out of the session. This
applies to resumed sessions too. Headless runs (`-p`) wait for all servers
before starting, with a live line per server on stderr. Their tools are
offered to the model as `mcp__<server>__<tool>` next to `bash`. The tool list
is fixed at the first model call and then stays fixed for the session so the
prompt cache stays warm: a server that connects later is not added (`/mcp`
says so).
Names are cut to `[a-zA-Z0-9_-]` and 64 characters. When that changes a name,
or two tools in the session would end up with the same one, an 8-character
hash of the original server and tool name is added
(`mcp__docs__search_v2_1a2b3c4d`), so names stay unique and stay the same from
run to run with the same servers. A tool whose input
schema can't be used (it must be a JSON object with `type: "object"`; a missing
`type` is filled in) is skipped with a warning shown at startup and in `/mcp`,
and the server's other tools still work. The API rejects `allOf`/`anyOf`/`oneOf`
at the top of a schema (zod unions produce them), so they are flattened into
one object: `allOf` branches are merged; `anyOf`/`oneOf` branches' properties
are combined, only keys every branch requires stay required, and the tool
description gets a line listing each alternative's required keys. The server
still validates the call. A branch that isn't an object schema skips the tool. Tool descriptions are capped at 4000
characters. A
server that fails to start is reported and skipped. Stdio servers' stderr goes
to `~/.freehold/mcp-logs/<server>.log`. `type` is `stdio` (default with
`command`), `http` (streamable HTTP, default with `url`), or `sse`. `${VAR}` in
`env` and `headers` is read from your environment. `/mcp` shows status.

### Skills

A skill is a folder with a `SKILL.md`:

```markdown
---
name: release
description: Cut a release: bump the version, tag, write the changelog
---
Steps... ($ARGUMENTS is what follows /release; ${SKILL_DIR} is this folder)
```

Skills are read from `~/.claude/skills`, `~/.freehold/skills`, and
`.claude/skills` / `.freehold/skills` in each folder from the repo root down to
the current folder. Later folders win on a name clash. The model gets each
skill's name, description, and path in the first message, and reads the
`SKILL.md` with the shell when it needs one. You can also run one directly with
`/release [args]`. Built-in commands win over skills of the same name.

### Hooks

Shell commands run at points in the loop. Each one gets a JSON event on stdin
(`hook_event_name`, `session_id`, `transcript_path`, `cwd`, plus `prompt`,
`tool_name`/`tool_input`/`tool_response` where they apply).

```json
{
  "hooks": {
    "PreToolUse":  [{ "matcher": "bash", "command": "~/bin/guard.sh" }],
    "PostToolUse": [{ "matcher": "mcp__.*", "command": "~/bin/log.sh", "timeout_s": 10 }],
    "Stop":        [{ "command": "npm test --silent >/dev/null 2>&1 || { echo 'tests fail' >&2; exit 2; }" }]
  }
}
```

| Event | Exit 2 (or stdout `{"decision":"block","reason":...}`) | Stdout on exit 0 |
|---|---|---|
| `SessionStart` | — | added to the first message |
| `UserPromptSubmit` | prompt not sent; reason shown to you | added to the prompt |
| `PreToolUse` | call not run; reason is its result | — |
| `PostToolUse` | reason appended to the result | appended to the result if JSON `additionalContext` |
| `Stop` | model continues with the reason (at most 8 times per turn) | — |

Any other non-zero exit is shown as a warning and does not block. `matcher` is
a regex on the tool name (`bash`, `mcp__server__tool`); omit it to match all.
The Claude Code shape `{ "matcher": ..., "hooks": [{ "type": "command",
"command": ... }] }` works too. Hooks run in the session folder with
`FREEHOLD_SESSION_ID` and `FREEHOLD_PROJECT_DIR` set; default timeout 60 s.

## Agent definitions and sub-agents

An agent definition is a markdown file, `NAME.md`, in an `agents/` folder.
The folders are searched like skills: `~/.claude/agents`, `~/.freehold/agents`,
then `.claude/agents` and `.freehold/agents` from the repo root down. Claude
Code agent files work. The body is added to the system prompt. Front matter
can set `name`, `description`, `model` (an id, `opus`/`sonnet`/`haiku`, or
`inherit`), `effort`, `max_turns`, `max_cost_usd`, `mcp` and `hooks`:

```
---
name: reviewer
description: Reviews a diff for bugs
model: sonnet
mcp: github, docs   # true (default): all servers · false: none · a list: only these
hooks: false        # true (default) or false
---
```

The `mcp` list can also be written `[github, docs]` or as a YAML list
(`mcp:` then `- github` lines). A name that isn't in `mcp_servers` gets a
warning and is skipped. `--no-mcp` and `--no-hooks` win over the definition:
they turn things off even when it asks for them. `freehold agents` and
`/agents` show a definition's `mcp`/`hooks` when they aren't the defaults, and
`/status` shows what the current session actually started and why.

```
freehold --agent reviewer                  # interactive, as reviewer
freehold -p --agent reviewer "check HEAD"  # headless (or -a FILE.md)
freehold agents                            # list them; /agents in a session
```

A resumed session keeps its agent. Flags (`--model`, `--effort`,
`--max-cost`, ...) beat the definition, which beats `config.json`.

**Sub-agents** are plain `freehold -p` runs started from a session's shell.
There's no special tool. The system prompt tells the model about it, and its
first message lists the agent definitions. Commands a session runs get
`FREEHOLD_PARENT_SESSION`, `FREEHOLD_DEPTH`, `FREEHOLD_PARENT_PID`,
`FREEHOLD_BUDGETS` and `FREEHOLD_BUDGET_USD`, so a `freehold` among them:

- is quiet: only its final reply on stdout and one `done` line on stderr
  (`--quiet` does this anywhere);
- counts its cost in the parent's meter, and in every session above that.
  After each step it writes its own spend to its parent's session folder. Totals
  are summed down the tree when they're read, so each step counts once, even if
  a middle agent was killed;
- obeys every budget: its own `max_cost_usd` (from `--max-cost`, its definition
  or `config.json`) covers it and its sub-agents, and each ancestor's covers
  that ancestor's whole tree. All of them are checked against live spend before
  every model call. In effect it gets the smaller of its own limit and what is
  left above it. It refuses to start once any of them is used up.
  Parallel agents share one budget. A step that has already started finishes,
  so the total can go over by at most one step per agent that is running
  at that moment;
- stops itself when its parent process is gone. Esc or a command timeout kills
  a sub-agent's process group, but not its own sub-agents, which run in their
  own groups. A killed agent keeps the spend of every step it finished; only the
  step in flight goes unrecorded. `FREEHOLD_BUDGET_USD` just tells it what was
  left when it started;
- refuses to start past `max_agent_depth` (default 2; 0 turns sub-agents off);
- is left out of `-c`, `/resume` and `freehold sessions`
  (`freehold sessions --subagents` shows them). Deleting a session in
  `/resume` deletes its sub-agents too.

Sub-agents get the same extensions as any other run: all configured MCP
servers and all hooks, unless their definition or `--no-mcp`/`--no-hooks` say
otherwise. Hooks stay on on purpose. They are often safety guards (a
`PreToolUse` hook that blocks some commands), and turning them off in children
by default would let a session get around them by delegating. (A model can
still pass `--no-hooks` itself; if that matters, have a `PreToolUse` hook
block it.) To slim down a
sub-agent, set `mcp:` (and, if you're sure, `hooks: false`) in its definition.
`--no-hooks` and `--no-mcp` work for any run.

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
- **Not implemented** from FreeHand: other providers (OpenAI and friends),
  command files, MCP resources and prompts (tools only), MCP OAuth, file snapshots and `/undo`, `/fork`, image
  paste, the web UI, vim mode, and Ctrl-F find. Scrolling uses your terminal's
  own scrollback.
