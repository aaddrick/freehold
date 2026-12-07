# Thinking blocks after the model edits its transcript

Source: docs/notes.md

- When the model edits its transcript, the next request carries no thinking blocks from history; text and tool calls are kept.
- Thinking blocks are dropped once: those from later steps are sent again.
- When nothing is edited, thinking blocks stay in history.
