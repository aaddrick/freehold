# MCP tool input schemas the API accepts

Source: docs/mcp-servers.md

- A tool whose input schema isn't an object schema is skipped with a warning shown at startup and in `/mcp`, and the server's other tools still work.
- A schema without `type` gets `type: "object"` filled in.
- A top-level `allOf` is merged into one object schema with every branch's properties and required keys.
- A top-level `anyOf`/`oneOf` is flattened into one object schema: properties are combined, only keys every branch requires stay required, and the tool's description lists each alternative's required keys.
- Tool descriptions are capped at 4000 characters.
