# MCP servers

MCP servers are configured under `mcp_servers` in the [config file](config.md), and their tools are offered to the model next to `bash`.

```json
{
  "mcp_servers": {
    "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
                "env": { "GITHUB_TOKEN": "${GITHUB_TOKEN}" } },
    "docs":   { "type": "http", "url": "https://example.com/mcp",
                "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" } }
  }
}
```

Servers start once, when freehold starts (`--no-mcp` skips them). Each one
gets 20 s; a failure's reason includes the last thing the server printed to
stderr. In the TUI they connect in the background: the session opens at once,
a line under the footer shows progress (`MCP 1/2 · slow starting… 3.1s`), and
`/mcp` has the per-server details. When all have settled you get a summary
(with any failures and warnings) in the scrollback. You can type right away.
Your first message waits for servers still starting ("Waiting for MCP servers:
…"); `Esc`/`Ctrl-C` skips them, and they're left out of the session. This
applies to resumed sessions too. Headless runs (`-p`) wait for all servers
before starting, with a live line per server on stderr. Their tools are
offered to the model as `mcp__<server>__<tool>` next to `bash`. The tool list
is fixed at the first model call and then stays fixed for the session so the
prompt cache stays warm: a server that connects later is not added (`/mcp`
says so).
Names are cut to `[a-zA-Z0-9_-]` and 64 characters. When that changes a name,
or two tools in the session would end up with the same one, an 8-character
hash of the original server and tool name is added
(`mcp__docs__search_v2_1a2b3c4d`), so names stay unique and stay the same from
run to run with the same servers. A tool whose input
schema can't be used (it must be a JSON object with `type: "object"`; a missing
`type` is filled in) is skipped with a warning shown at startup and in `/mcp`,
and the server's other tools still work. The API rejects `allOf`/`anyOf`/`oneOf`
at the top of a schema (zod unions produce them), so they are flattened into
one object: `allOf` branches are merged; `anyOf`/`oneOf` branches' properties
are combined, only keys every branch requires stay required, and the tool
description gets a line listing each alternative's required keys. The server
still validates the call. A branch that isn't an object schema skips the tool. Tool descriptions are capped at 4000
characters. A
server that fails to start is reported and skipped. Stdio servers' stderr goes
to `~/.freehold/mcp-logs/<server>.log`. `type` is `stdio` (default with
`command`), `http` (streamable HTTP, default with `url`), or `sse`. A stdio
server runs in the session's folder unless it sets `cwd`. `${VAR}` in `env`
and `headers` is read from your environment. `"disabled": true` keeps a server
configured but doesn't start it. `/mcp` shows status.
