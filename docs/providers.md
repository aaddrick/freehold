# Other model providers

Besides Anthropic models, freehold can talk to anything that serves the OpenAI
Chat Completions API: OpenAI, Ollama, LM Studio, llama.cpp's `llama-server`,
vLLM, OpenRouter and the like.

## Choosing a model

Name the model `PROVIDER/model`, with `-m`, `/model`, `"model"` in config or
`model:` in an agent definition:

```sh
freehold -m ollama/qwen3-coder
freehold -p -m openai/gpt-5.1 "summarize this repo"
```

Model ids without a `/` go to the Anthropic API. A prefix that isn't a
built-in or configured provider is an error that lists the known ones.

Three providers are built in:

| Name       | Base URL                    | Key                         | Cost |
|------------|-----------------------------|-----------------------------|------|
| `openai`   | `https://api.openai.com/v1` | `OPENAI_API_KEY`            | unknown |
| `ollama`   | `http://localhost:11434/v1` | none                        | $0 |
| `lmstudio` | `http://localhost:1234/v1`  | none                        | $0 |

## Configuring providers

Add or override providers under `providers` in `~/.freehold/config.json`.
Fields you set replace the built-in ones; the rest are kept.

```json
{
  "providers": {
    "ollama": { "base_url": "http://gpu-box:11434/v1", "models": ["qwen3-coder", "gpt-oss:20b"] },
    "openai": { "reasoning_effort": true, "price": { "input": 1.25, "output": 10, "cache_read": 0.125 } },
    "llama": { "base_url": "http://localhost:8080/v1", "reasoning_effort": ["low", "high", "xhigh"], "price": { "input": 0, "output": 0 } },
    "openrouter": { "base_url": "https://openrouter.ai/api/v1", "api_key_env": "OPENROUTER_API_KEY" }
  }
}
```

- `base_url`: the Chat Completions base URL (requests go to `BASE/chat/completions`).
- `api_key_env`: environment variable with the API key, sent as a Bearer token.
  If the variable is unset, the turn fails with a message saying so. `api_key`
  holds the key directly instead.
- `headers`: extra HTTP headers.
- `models`: shown in the `/model` picker as `NAME/model`. Any model id works
  with `-m` and `/model NAME/model` whether listed or not.
- `price`: USD per million tokens (`input`, `output`, optional `cache_read`)
  for every model of the provider. Without it, cost shows as unknown and
  those calls count as $0 toward `max_cost_usd`.
- `reasoning_effort`: send `reasoning_effort`. `true` sends `low`, `medium`, or
  `high` for `high` and above. A list such as `["low", "high", "xhigh"]` names
  the levels the model accepts: a chosen level on the list is sent as is, and
  any other becomes the highest listed level below it (or the lowest listed
  level if none is below). Off by default because models without reasoning
  reject it. The meter shows the effort actually sent, or `effort n/a` when
  it's off.

## What differs from Anthropic models

- The transcript stays in Messages API form, so a session can switch between
  providers with `/model`. Anthropic thinking blocks aren't sent to other
  providers.
- Reasoning text that a server streams (`reasoning_content` or `reasoning`)
  shows when `show_thinking` is on, but isn't kept in the transcript.
- No output limit is sent: `max_tokens` applies to Anthropic models only.
- `fallbacks`, prompt caching controls and `reasoning_effort` (unless turned on
  above) are Anthropic-only and ignored. Cached tokens are counted when the
  server reports them.
- Tool calling must be supported by the model and server. The system prompt
  is long, so local servers need a large context window. Ollama defaults to a
  small one: raise it with `OLLAMA_CONTEXT_LENGTH` (e.g. 32768 or more).
