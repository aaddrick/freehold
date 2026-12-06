# Headless runs separate the reply from the activity

Source: docs/running.md, `freehold --help`

- `freehold -p "task"` prints only the final reply on stdout; tool activity and the session summary go to stderr.
- `--json` prints one JSON event per line on stdout, starting with the session.
- `freehold -p -` reads the task from stdin.
