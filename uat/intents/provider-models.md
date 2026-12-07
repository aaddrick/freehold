# Models from other providers

Source: docs/providers.md

- A model named `NAME/model` goes to that provider's Chat Completions endpoint (`BASE/chat/completions`), asking for `model`, whether it's chosen with `-m`, with `"model"` in config or with `/model NAME/model` in the TUI.
- A model id without a `/` goes to the Anthropic API.
- A prefix that isn't a built-in or configured provider is an error that lists the known providers.
- `openai`, `ollama` and `lmstudio` are built in. Configuring one replaces only the fields you set: the rest are kept (`openai` still reads `OPENAI_API_KEY`, `ollama` and `lmstudio` still cost $0, `openai`'s cost is unknown).
