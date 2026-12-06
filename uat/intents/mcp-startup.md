# MCP servers start without blocking the prompt

Source: docs/mcp-servers.md

- The prompt is usable at once while MCP servers start; a line shows their progress, and `/mcp` shows per-server details.
- When every server has settled, a summary shows how many connected, how many tools there are, and why any failed.
- The first message waits for servers still starting; Esc skips them, sends the message, and leaves them out of the session.
- Quitting while servers are still starting is prompt and leaves no server process behind.
