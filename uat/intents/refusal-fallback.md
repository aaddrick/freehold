# Refusal fallback

Source: docs/notes.md, docs/config.md

- Requests to Anthropic models carry `fallbacks: "default"` and the beta `server-side-fallback-2026-07-01`.
- With `"fallbacks": false` in the config, requests carry neither.
- Requests to other providers never carry them.
