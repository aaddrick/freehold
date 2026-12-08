# freehold docs

The front door is the repo [README](../README.md). Everything past the
quickstart lives here, grouped by what you're trying to do.

## Start here

- [Running freehold](running.md): install, run, the test suites and CI, the
  command-line forms and options, headless exit codes, and sending images.
- [Intents and acceptance tests](uat.md): what freehold promises, the
  black-box tests that prove it, and how to change either.
- [Keys and commands](keys-and-commands.md): every key binding and slash
  command in the TUI.
- [Background jobs](background-jobs.md): running commands in the
  background, checking on and stopping them, and when they end.

## Reference

- [Config](config.md): `~/.freehold/config.json` settings and where AGENTS.md
  files are read from.
- [Other model providers](providers.md): OpenAI, Ollama, LM Studio and other
  OpenAI-compatible servers, selected with `NAME/model`.
- [MCP servers](mcp-servers.md): configuring servers, startup behavior, and
  how tool names and schemas are handled.
- [Skills](skills.md): the `SKILL.md` format and where skills are found.
- [Hooks](hooks.md): hook events, what blocking does, and the config shape.
- [Agent definitions and sub-agents](agents.md): agent files, `--agent`, and
  how sub-agents share budgets, depth limits and extensions.

## Background

- [Contributing](../CONTRIBUTING.md): issues, development, commits, and
  [instructions for coding agents](../AGENTS.md).
- [Releasing](releasing.md): the daily release, how versions are chosen, and
  publishing to npm.
- [Notes](notes.md): thinking blocks after self-edits, refusal fallback, and
  what is not implemented from FreeHand.
