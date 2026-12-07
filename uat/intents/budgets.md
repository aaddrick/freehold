# Budgets stop a run

Source: docs/agents.md, docs/config.md, docs/running.md, `freehold --help`

- `--max-turns N` stops the run after N model calls; a headless run exits 1 and says on stderr that `max_turns` was reached.
- `--max-cost USD` is checked before every model call: once the session has cost that much, no further call is made, and a headless run exits 1 and says on stderr that `max_cost_usd` was reached.
- A model call that has already started finishes, so a run goes over its cost limit by at most one step.
- The session's cost counts across runs: continuing a session that has already spent its `--max-cost` makes no model call.
- `max_turns` and `max_cost_usd` in `config.json` set the same limits.
- A flag beats an agent definition, which beats `config.json`.
- In the TUI, a limit stops the turn, says why, and the prompt stays usable.
