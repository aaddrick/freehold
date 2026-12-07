# MCP servers' tools are offered to the model

Source: docs/mcp-servers.md, docs/running.md

- A configured server's tools are offered to the model as `mcp__<server>__<tool>` next to `bash`, and a call reaches the server and returns its result to the model.
- A headless run waits for every server before the first model call, with a line per server on stderr.
- `--no-mcp` doesn't start the configured servers.
- A server that fails to start is reported with the last thing it printed to stderr, and is skipped while the other servers work.
- A server with `"disabled": true` stays configured but isn't started.
- `${VAR}` in a server's `env` is read from the user's environment.
- A stdio server runs in the session's folder unless it sets `cwd`.
- A stdio server's stderr goes to `~/.freehold/mcp-logs/<server>.log`.
