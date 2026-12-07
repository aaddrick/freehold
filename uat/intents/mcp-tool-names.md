# MCP tool names the API accepts

Source: docs/mcp-servers.md

- A tool name that only uses `[a-zA-Z0-9_-]` and fits in 64 characters is offered as plain `mcp__<server>__<tool>`.
- Other characters are replaced and long names are cut to 64 characters, with an 8-character hash added so the name stays unique.
- When two tools would end up with the same name, the hash is added so both are offered under different names.
- The names are the same from run to run with the same servers.
