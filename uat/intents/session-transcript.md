# A session's context is a file

Source: README.md (Memory), docs/running.md

- A session's whole context is kept in `~/.freehold/sessions/<id>/transcript.json` (under `FREEHOLD_HOME` when it's set), as a JSON array of messages holding the conversation.
- The system prompt tells the model where that file is.
- Edits to the file take effect on the model's next step: the next request carries the edited conversation.
- Edits made to the file between runs are what `--resume` continues from.
- An edit that isn't valid JSON is rejected: the model is told so, and the previous transcript is kept.
- An edit that leaves a tool call without its result, or a result without its call, is repaired, so the next request still pairs every tool call with its result.
- In the TUI, an edit shows "✎ The model edited its context".
