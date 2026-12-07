# Switching providers in a session

Source: docs/providers.md

- A session can switch to another provider part-way, and that provider gets the earlier conversation.
- Anthropic thinking blocks aren't sent to other providers.
- No output limit (`max_tokens`) is sent to other providers.
- Reasoning text a provider streams shows in the TUI when `show_thinking` is on, but isn't kept in the transcript.
