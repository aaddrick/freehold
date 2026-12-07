# PreToolUse hooks can stop a tool call

Source: docs/hooks.md

- When a `PreToolUse` hook exits 2, the call is not run and the reason is what the model gets as its result.
- Stdout `{"decision":"block","reason":...}` blocks the call the same way.
- It gets `tool_name`, `tool_input` and `tool_use_id` in the JSON event on stdin.
