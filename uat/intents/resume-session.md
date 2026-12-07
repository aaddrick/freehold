# Resuming a session by id

Source: docs/running.md, docs/agents.md, `freehold --help`

- Every run names its session: a headless run prints the session id on stderr when it's done.
- `freehold --resume ID` continues that session, even when it isn't the latest one, so the model sees that session's earlier conversation and nothing from other sessions.
- `freehold --resume` with an id that doesn't exist says so and doesn't start (exit code 2).
- A resumed session keeps the agent definition it was started with, without passing `--agent` again.
