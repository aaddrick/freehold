# UserPromptSubmit hooks can add to or block a prompt

Source: docs/hooks.md

- What a `UserPromptSubmit` hook prints on stdout (exit 0) is added to the prompt the model gets.
- When it exits 2, the prompt is not sent to the model and the reason is shown to the user.
- Stdout `{"decision":"block","reason":...}` blocks the prompt the same way.
- It gets the prompt in the JSON event on stdin.
