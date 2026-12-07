# Agent definitions choose MCP servers and hooks

Source: docs/agents.md

- `mcp: true` (or no `mcp` line) starts all configured MCP servers, `mcp: false` none, and a list only the servers named; the list can be written `a, b`, `[a, b]` or as a YAML list.
- A server name in the list that isn't configured gets a warning and is skipped.
- `hooks: false` turns the configured hooks off; by default they run.
- `--no-mcp` and `--no-hooks` win over a definition: they turn MCP servers and hooks off even when it asks for them.
- `freehold agents` and `/agents` show a definition's `mcp`/`hooks` when they aren't the defaults.
- `/status` shows which MCP servers the session started and whether hooks are on, and why.
