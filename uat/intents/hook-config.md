# Hooks are configured, scoped and run the documented way

Source: docs/hooks.md, docs/running.md, docs/keys-and-commands.md

- `matcher` is a regex that must match the whole tool name: a partial match doesn't fire; an omitted matcher or `*` matches every tool.
- The Claude Code shape `{ "matcher": ..., "hooks": [{ "type": "command", "command": ... }] }` works too.
- Hooks run in the session's working folder with `FREEHOLD=1`, `FREEHOLD_SESSION_ID` and `FREEHOLD_PROJECT_DIR` set.
- Any non-zero exit other than 2 is shown as a warning and does not block.
- A hook running past its `timeout_s` doesn't hold up the run.
- `--no-hooks` turns hooks off for a run.
- `/hooks` in the TUI lists the configured hooks.
