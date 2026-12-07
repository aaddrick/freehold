# --version prints the running version

Source: issue #22

- `freehold --version` prints the version of the freehold that's running, and nothing else, on stdout and exits 0 without starting a session.
- `--help` lists `--version`.
- MCP servers are told the version of the freehold that's running.
