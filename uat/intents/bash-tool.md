# The model's shell: one bash tool

Source: README.md (Shell), docs/config.md

- The model is offered one tool, `bash`, with `command`, `description` and an optional `timeout_s`.
- The command's description is shown to the user as its title.
- A command that runs past its `timeout_s` is killed together with everything it started, and the model is told it timed out.
- `bash_timeout_s` in the config sets the timeout of a command that doesn't give one.
- `tool_output_max_chars` in the config caps how much of a command's output the model gets.
- A job the model detaches with `&` or `nohup` doesn't hold the turn open; it keeps running.
- Esc in the TUI kills the running command and everything it started.
