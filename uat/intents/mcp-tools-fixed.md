# The tool list is fixed at the first model call

Source: docs/mcp-servers.md

- A server that connects after the first model call is not added to the session: later requests still lack its tools, and `/mcp` says so.
