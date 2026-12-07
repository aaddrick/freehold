# Running freehold

How to install, run and test freehold, and the command-line forms it accepts.

```sh
npm install
ant auth login        # or: export ANTHROPIC_API_KEY=...
npm run dev           # interactive TUI in the current folder
npm run demo          # the TUI against a scripted fake model: no API key, no cost
npm test
npm run test:uat      # builds, then the acceptance tests: intents, headless runs, the TUI in a pty
npm run build && node dist/cli.js --help
```

`npm run test:uat` checks freehold against its intents: short statements of
what it promises, each proven by black-box tests that drive the built CLI
headless and in a pseudo-terminal (through a small python3 helper, no native
modules). It makes no network calls; the TUI tests skip themselves when
python3 is missing. See [Intents and acceptance tests](uat.md). CI
(`.github/workflows/ci.yml`) runs typecheck, the unit tests, the acceptance
tests and the build on Ubuntu and macOS with Node 22 and 24, and checks that
changes to existing intents and acceptance tests follow the rules in uat.md.

```
freehold                      new session here
freehold -c / --resume ID     continue
freehold -p "task" [--json]   headless (activity on stderr, reply on stdout; JSONL with --json)
git diff | freehold -p -      task from stdin
freehold sessions [--all]
```

Headless exit codes: 0 ok, 1 error or limit, 2 could not start, 130 interrupted.

Set `NO_COLOR` to any non-empty value (see [no-color.org](https://no-color.org))
and the TUI draws no color: the banner shows plain `freehold`, and color is
dropped from everything else, including command output. Bold, dim and the
inverse cursor stay. An empty `NO_COLOR` keeps color.
