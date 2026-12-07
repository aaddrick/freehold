# PostToolUse hooks can add to a tool's result

Source: docs/hooks.md

- When a `PostToolUse` hook exits 2, the reason is appended to the result the model gets.
- On exit 0, JSON stdout with `additionalContext` is appended to the result.
- It gets `tool_name`, `tool_input`, `tool_use_id` and `tool_response` in the JSON event on stdin.
