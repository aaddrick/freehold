# Config

The optional config file and its settings; [MCP servers](mcp-servers.md), [skills](skills.md) and [hooks](hooks.md) have their own pages.

Optional: `~/.freehold/config.json` (`$FREEHOLD_HOME/config.json` when
`FREEHOLD_HOME` is set). Anything you leave out keeps its default:

| Setting | Default | |
|---|---|---|
| `model` | `claude-opus-5-5` | or `NAME/model` for [other providers](providers.md) |
| `reasoning_effort` | `high` | `low`, `medium`, `high`, `xhigh` or `max` |
| `bash_timeout_s` | `120` | default timeout of a command |
| `tool_output_max_chars` | `30000` | output of one command the model gets |
| `max_tokens` | `64000` | output limit per call (Anthropic models) |
| `max_turns` | `null` | model calls per turn (headless runs: 1000) |
| `max_cost_usd` | `null` | stop when the session costs this much |
| `max_agent_depth` | `2` | how deep sub-agents nest; 0 turns them off |
| `show_thinking` | `false` | show the model's thinking text |
| `notify` | `bell` | ring after turns over 30 s, or `off` |
| `fallbacks` | `true` | refusal fallback (see [notes](notes.md)) |
| `mcp_servers` | `{}` | see [MCP servers](mcp-servers.md) |
| `hooks` | `{}` | see [hooks](hooks.md) |
| `providers` | `{}` | OpenAI-compatible endpoints; see [other model providers](providers.md) |

Command-line flags beat an [agent definition](agents.md), which beats the
config file.

AGENTS.md files are read from `~/.freehold/AGENTS.md`
and from the repo root down to the current folder (CLAUDE.md where a folder
has none), then sent with the first message.
