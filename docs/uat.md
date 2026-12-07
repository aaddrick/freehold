# Intents and acceptance tests

freehold's behavior is defined by **intents**: short statements, in a user's
words, of what freehold promises to do. Each intent is paired with
**acceptance tests** that check it from the outside, the way a user would. The
intents are the contract. The code and the unit tests are how we meet it.

```
uat/
  intents/              one file per intent: what freehold promises
  *.test.ts             the acceptance tests that prove them
  harness/              drives the built CLI, a fake model server, a fake MCP server
```

## Intents

An intent is a Markdown file in `uat/intents/`. Its file name is its id.

```md
# Ctrl-C quits

Source: docs/keys-and-commands.md

- On an idle prompt, Ctrl-C clears whatever is typed and shows a hint to press it again.
- A second Ctrl-C within the window quits with exit code 0 and prints how to resume the session.
```

- **Title:** the behavior, in plain words.
- **Source:** where the expectation came from: an issue ("issue #9"), a doc, a
  user report. Not the code.
- **Statements:** one line per thing a user can observe. Say what happens, not
  how it's built.

New intents come from issues. An issue's "What should happen" becomes a new
intent, or new lines in an existing one.

## Acceptance tests

Tests live in `uat/*.test.ts`. Every test name starts with the id of the intent
it proves, `"ctrl-c-quits: a second Ctrl-C after the window doesn't quit"`.
Every intent needs at least one test, and every test must name an intent that
exists.

Acceptance tests are black-box. They run the built CLI (`dist/cli.js`) through
`uat/harness` and never import from `src/`:

- `World` is a fresh user with its own home, `FREEHOLD_HOME` and project
  folder. `world.run([...])` runs a headless command and returns the exit code,
  stdout and stderr. `world.term()` starts the TUI in a pseudo-terminal: send
  keys, wait for what's on screen, quit.
- `fakeApi` is a local stand-in for the Messages API, reached through
  `ANTHROPIC_BASE_URL`. It scripts the model's replies and records every
  request.
- `world.mcpServers` configures real MCP server processes from
  `harness/mcp-server.ts`.

```sh
npm run test:uat     # builds, checks intents against tests, runs the tests
npm run uat:guard    # checks this branch's commits against the rule below
```

The TUI tests need python3 and skip themselves without it. The npm package
test packs a copy of the checkout and installs the package, so it needs npm and
the npm registry.

## Changing the contract

Adding intents and tests is free. Changing or deleting an **existing** one
changes what freehold promises, so it has to be visible:

- Do it in a commit of its own that doesn't touch `src/`.
- Say why in the commit body with an `Intent-change:` line:

  ```
  UAT: Ctrl-C quits after one press when the input is empty

  Intent-change: issue #14 asks for a single press to quit an empty prompt.
  ```

"Existing" means already on `main`. Intents and tests added on your branch can
be edited freely until they merge. The harness counts as contract too.

A failing acceptance test means the code is wrong until shown otherwise. Fix
the code. Change a test only when the intended behavior has changed, and then
change the intent with it.

CI enforces all of this. `npm run test:uat` fails if an intent has no test or a
test has no intent, and the `acceptance-contract` job fails on a contract
change that breaks the rule.

## Unit tests

`npm test` (`test/*.test.ts`) tests pieces of the code directly. Those tests
are for fast feedback and edge cases, and you can change them along with the
code. They don't define what freehold promises. The intents do.
