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

## Images

Name an image file in a prompt and it is sent to the model with the text, in
the TUI, headless (`freehold -p "what's wrong in shot.png"`, or a task from
stdin) and with other providers. Names ending in `.png`, `.jpg`, `.jpeg`,
`.gif` or `.webp` are looked for, and the file's contents must be a PNG, JPEG,
GIF or WebP image of up to 3.75 MB (the API's 5 MB once encoded). The path
can be absolute, relative to the working folder, start with `~`, or be quoted
or backslash-escaped the way terminals paste a dragged-in file. Each attached
image shows as `attached image NAME` in the TUI and on stderr. A file that
doesn't exist stays plain text, so "save it as logo.png" sends nothing extra.
A file too large or not really an image is left out with a warning, and the
message still goes. Output shared with `!cmd` never attaches images.

The model can look at images too, ones it found or made, without you naming
them. Each command it runs in the foreground has `$FREEHOLD_VIEW`, the name of a
file. Image paths the command writes there, one per line, come back as images
with the command's result (`screencapture -x shot.png && echo shot.png >>
"$FREEHOLD_VIEW"`). The same types and size limit apply. A missing or unusable
file comes back to the model as a line saying why. The TUI and headless stderr
show `looked at image NAME`, and the system prompt tells the model how this
works. Background jobs don't get `$FREEHOLD_VIEW`.

Images stay in the transcript, and one request can carry at most 100 images
and 24 MB of them. Once the context is that full, a new image from you or the
model is refused with a reason and the message still goes. The model can make
room by removing old images from its transcript.
