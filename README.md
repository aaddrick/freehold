<h1 align="center"><img src="docs/assets/logo.svg" alt="freehold" width="420"></h1>

A terminal coding agent in the style of Microsoft Research's
[FreeHand](https://microsoft.github.io/FreeHand/). It is built on
[Ink](https://github.com/vadimdemedes/ink), the React-for-the-terminal library
Claude Code's UI uses. It talks to Claude through the Anthropic TypeScript SDK,
and to OpenAI, Ollama, LM Studio and other OpenAI-compatible servers through
their Chat Completions API.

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
  `<meter>turn … · model … · effort … · context … tokens · session … in (…% cached) / … out · cost $… · elapsed …</meter>`.
  `effort` is the reasoning effort the model is actually sent (`n/a` when its
  provider gets none), and the cost reads `cost unknown` for a model without a
  price.

## Run

```sh
npm install -g @aaddrick/freehold     # needs Node 22 or newer
ant auth login        # or: export ANTHROPIC_API_KEY=...
                      # (or -m ollama/MODEL, openai/MODEL: see docs/providers.md)
freehold              # interactive TUI in the current folder
```

From a clone of this repo instead:

```sh
npm install
npm run dev           # interactive TUI in the current folder
npm run demo          # the TUI against a scripted fake model: no API key, no cost
```

```
freehold                      new session here
freehold -c / --resume ID     continue
freehold -p "task" [--json]   headless (activity on stderr, reply on stdout; JSONL with --json)
git diff | freehold -p -      task from stdin
freehold -a NAME              run as an agent definition
freehold sessions [--all]
freehold agents
```

`freehold --help` lists every option.

The rest of the manual lives in [docs/](docs/index.md):

- [Running freehold](docs/running.md): tests, CI, the build, the command-line
  forms and options, and headless exit codes.
- [Intents and acceptance tests](docs/uat.md): what freehold promises and the
  black-box tests that prove it.
- [Keys and commands](docs/keys-and-commands.md): every key binding and slash
  command in the TUI.
- [Config](docs/config.md): `~/.freehold/config.json` settings and AGENTS.md
  loading.
- [Other model providers](docs/providers.md): OpenAI, Ollama, LM Studio and
  other OpenAI-compatible servers, selected with `NAME/model`.
- [MCP servers](docs/mcp-servers.md): configuring servers, startup, and tool
  naming.
- [Skills](docs/skills.md): the `SKILL.md` format and where skills are found.
- [Hooks](docs/hooks.md): hook events and what blocking does.
- [Agent definitions and sub-agents](docs/agents.md): agent files, `--agent`,
  and sub-agent budgets and limits.
- [Notes](docs/notes.md): thinking after self-edits, refusal fallback, and
  what is not implemented from FreeHand.

Contributing? See [CONTRIBUTING.md](CONTRIBUTING.md). Coding agents also read
[AGENTS.md](AGENTS.md).

freehold is released under the [MIT License](LICENSE).
