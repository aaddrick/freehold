# MCP servers reached over HTTP

Source: docs/mcp-servers.md

- A server with a `url` is reached over streamable HTTP (`"type": "http"`, the default with `url`), and its tools are offered and called like a stdio server's.
- A server with `"type": "sse"` is reached over SSE, and its tools work too.
- A server's `headers` are sent with its requests, with `${VAR}` read from the user's environment.
