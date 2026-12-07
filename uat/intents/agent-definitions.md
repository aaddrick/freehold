# Agent definitions

Source: docs/agents.md, docs/running.md

- Agent definitions are `NAME.md` files in `agents/` folders, searched like skills: `~/.claude/agents`, `~/.freehold/agents`, then `.claude/agents` and `.freehold/agents` from the repo root down; a later folder wins on a name clash.
- `freehold agents` lists the definitions with their descriptions; `/agents` in a session lists them too.
- `--agent NAME` runs as a definition, and `-a FILE.md` runs as a definition file anywhere; the definition's body is added to the system prompt.
- Claude Code agent files work: front matter freehold doesn't use is ignored.
- Front matter `model` sets the model: an id as given, `opus`/`sonnet`/`haiku`/`fable` for a model of that family, `inherit` for the session's own model.
- Front matter `effort` sets the reasoning effort.
- Flags (`--model`, `--effort`) beat the definition, which beats `config.json`.
