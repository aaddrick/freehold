# Config

The optional config file and its settings; [MCP servers](mcp-servers.md), [skills](skills.md) and [hooks](hooks.md) have their own pages.

Optional: `~/.freehold/config.json` (or `$FREEHOLD_HOME`). Defaults are in
`src/config.ts`: `model` (`claude-opus-5-5`), `reasoning_effort` (`high`),
`bash_timeout_s`, `tool_output_max_chars`, `max_tokens`, `max_turns`,
`max_cost_usd`, `max_agent_depth`, `show_thinking`, `notify` (`bell` after turns over 30 s, or
`off`), `fallbacks`, and `providers` (OpenAI-compatible endpoints; see
[other model providers](providers.md)). AGENTS.md files are read from `~/.freehold/AGENTS.md`
and from the repo root down to the current folder (CLAUDE.md where a folder
has none), then sent with the first message.
