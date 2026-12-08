# Notes

Implementation notes and the parts of FreeHand freehold does not implement.

- **Thinking and self-edits.** Claude's thinking blocks are bound to the exact
  history that produced them. Replaying them after the transcript was edited is
  rejected with a 400 on enforced accounts. So when the model edits its
  transcript, the harness drops the thinking blocks from history once; text and
  tool calls are kept. When nothing is edited, history stays append-only and
  the prompt cache stays warm.
- **Refusal fallback** is on for Anthropic models (requests carry
  `fallbacks: "default"` and the beta `server-side-fallback-2026-07-01`). If
  the model declines for policy reasons, the API retries on its default
  fallback model. Set `"fallbacks": false` in the config to turn it off.
- **Not implemented** from FreeHand: command files, MCP resources and prompts (tools only), MCP OAuth, file snapshots and `/undo`, `/fork`, pasting an
  image from the clipboard (name the file instead), the web UI, vim mode, and Ctrl-F find. Scrolling uses your terminal's
  own scrollback.
