# AGENTS.md instructions

Source: docs/config.md

- `AGENTS.md` in `~/.freehold` (`$FREEHOLD_HOME` when set) is sent to the model.
- `AGENTS.md` files from the repo root down to the current folder are sent too; a folder without one has its `CLAUDE.md` sent instead.
- They are sent with the first message of a session, not again with later ones.
