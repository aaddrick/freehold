# Resumed sessions connect MCP servers in the background too

Source: docs/mcp-servers.md

- A session resumed with `--resume ID` or `-c` opens at once while MCP servers connect; its first message waits for servers still starting, and Esc skips them.
