# SessionStart hooks run when a session starts

Source: docs/hooks.md

- A `SessionStart` hook runs when a session starts.
- What it prints on stdout (exit 0) is added to the first message the model gets.
- It gets a JSON event on stdin with `hook_event_name`, `session_id`, `transcript_path`, `cwd` and `source`.
