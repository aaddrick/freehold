# Running freehold

How to install, run and test freehold, and the command-line forms it accepts.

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
