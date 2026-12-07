# Running freehold

How to install, run and test freehold, and the command-line forms it accepts.

freehold needs Node 22 or newer. Install it from npm:

```sh
npm install -g @aaddrick/freehold
ant auth login        # or: export ANTHROPIC_API_KEY=...
freehold --help
```

To work on it, run it from a clone of this repo instead:

```sh
npm install
ant auth login        # or: export ANTHROPIC_API_KEY=...
                      # (OPENAI_API_KEY for openai/ models: see providers.md)
npm run dev           # interactive TUI in the current folder
npm run demo          # the TUI against a scripted fake model: no API key, no cost
npm test
npm run test:uat      # builds, then the acceptance tests: intents, headless runs, the TUI in a pty
npm run uat:guard     # checks this branch's changes to existing intents and tests
npm run build && node dist/cli.js --help
```

`npm run test:uat` checks freehold against its intents: short statements of
what it promises, each proven by black-box tests that drive the built CLI
headless and in a pseudo-terminal (through a small python3 helper, no native
modules). The only network use is the npm package test, which packs freehold
and installs it with its dependencies from the npm registry. The TUI tests skip
themselves when python3 is missing. See [Intents and acceptance tests](uat.md). CI
(`.github/workflows/ci.yml`) runs typecheck, the unit tests, the acceptance
tests and the build on Ubuntu and macOS with Node 22 and 24, and checks that
changes to existing intents and acceptance tests follow the rules in uat.md.

```
freehold                      new session here
freehold -c / --resume ID     continue
freehold -p "task" [--json]   headless (activity on stderr, reply on stdout; JSONL with --json)
git diff | freehold -p -      task from stdin
freehold -a NAME              run as an agent definition (see agents.md)
freehold sessions [--all]     list sessions (--subagents includes sub-agent runs)
freehold agents               list agent definitions
```

Options (also in `freehold --help`; with `-p` they can go before or after the task):

```
-m, --model ID          model (default claude-opus-5-5; NAME/model for other providers)
-e, --effort LEVEL      low|medium|high|xhigh|max
-C, --cwd DIR           working folder
-a, --agent NAME|FILE   run as an agent definition
--no-mcp                don't start the configured MCP servers
--no-hooks              don't run the configured hooks
-q, --quiet             headless: only errors on stderr (default for sub-agents)
--max-turns N           stop after N model calls (headless default 1000)
--max-cost USD          stop when the session costs this much
--version               print the version
```

The TUI starts at the top of a clear screen. What was on the screen before
moves into the terminal's scrollback, so you can still scroll up to it.

Sessions and settings live in `~/.freehold`, or `$FREEHOLD_HOME` when it's set.

Headless exit codes: 0 ok, 1 error or limit, 2 could not start, 3 a sub-agent
refused to start (depth limit or budget used up), 130 interrupted.

Set `NO_COLOR` to any non-empty value (see [no-color.org](https://no-color.org))
and the TUI draws no color: the banner shows plain `freehold`, and color is
dropped from everything else, including command output. Bold, dim and the
inverse cursor stay. An empty `NO_COLOR` keeps color.
