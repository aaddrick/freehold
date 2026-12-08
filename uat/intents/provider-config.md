# Configuring a provider

Source: docs/providers.md, README.md, issue #33

- With `api_key_env`, the key in that environment variable is sent as a Bearer token; if the variable is unset, the turn fails with a message naming it.
- With `api_key`, that key is sent as a Bearer token.
- `headers` are sent with every request.
- `models` are offered in the `/model` picker as `NAME/model`, and picking one uses it.
- With `price`, the meter shows the real cost of the provider's calls; without it, the meter reads `cost unknown`.
- Cached tokens the server reports are counted: they show as the meter's cached share.
- Calls to a provider without `price` count as $0 toward `max_cost_usd`, so they never stop a run by cost.
- With `reasoning_effort: true`, requests carry `reasoning_effort` (`low`, `medium`, or `high` for `high` and above) and the meter shows the effort sent; without it, none is sent and the meter reads `effort n/a`.
- With `reasoning_effort` set to a list of levels, a chosen level on the list is sent as is, and the meter shows it.
- A chosen level not on the list is sent as the highest listed level below it, or the lowest listed level if none is below; a level off the list is never sent.
