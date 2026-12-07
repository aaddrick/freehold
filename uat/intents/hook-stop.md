# Stop hooks can send the model back to work

Source: docs/hooks.md

- When a `Stop` hook exits 2, the model continues with the reason instead of ending the turn.
- This happens at most 8 times per turn; after that the turn ends.
- It gets `stop_hook_active` in the JSON event on stdin.
