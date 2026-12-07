# The config file

Source: docs/config.md

- Settings are read from `config.json` in `$FREEHOLD_HOME`, or in `~/.freehold` when `FREEHOLD_HOME` isn't set.
- Settings left out keep their defaults: model `claude-opus-5-5`, reasoning effort `high`, `max_tokens` 64000.
- `model`, `reasoning_effort` and `max_tokens` from the config file are used for the model calls.
