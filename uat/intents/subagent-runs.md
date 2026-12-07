# Sub-agents are freehold -p runs from a session's shell

Source: docs/agents.md, docs/running.md

- Commands a session runs get `FREEHOLD_PARENT_SESSION` (the session's id), `FREEHOLD_DEPTH`, `FREEHOLD_PARENT_PID` (the session's process), and, when it has a budget, `FREEHOLD_BUDGETS` and `FREEHOLD_BUDGET_USD` (what is left).
- A `freehold -p` started from a session's shell is quiet: only its final reply on stdout and one `done` line on stderr.
- `--quiet` makes any headless run quiet the same way.
- A session's first message lists the agent definitions, a sub-agent's included.
- Sub-agents get all configured MCP servers and hooks by default.
