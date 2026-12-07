# Hooks

Hooks are configured under `hooks` in the [config file](config.md).

Shell commands run at points in the loop. Each one gets a JSON event on stdin
(`hook_event_name`, `session_id`, `transcript_path`, `cwd`, plus `source`,
`prompt`, `tool_name`/`tool_input`/`tool_use_id`/`tool_response` or
`stop_hook_active` where they apply).

```json
{
  "hooks": {
    "PreToolUse":  [{ "matcher": "bash", "command": "~/bin/guard.sh" }],
    "PostToolUse": [{ "matcher": "mcp__.*", "command": "~/bin/log.sh", "timeout_s": 10 }],
    "Stop":        [{ "command": "npm test --silent >/dev/null 2>&1 || { echo 'tests fail' >&2; exit 2; }" }]
  }
}
```

| Event | Exit 2 (or stdout `{"decision":"block","reason":...}`) | Stdout on exit 0 |
|---|---|---|
| `SessionStart` | — | added to the first message |
| `UserPromptSubmit` | prompt not sent; reason shown to you | added to the prompt |
| `PreToolUse` | call not run; reason is its result | — |
| `PostToolUse` | reason appended to the result | appended to the result if JSON `additionalContext` |
| `Stop` | model continues with the reason (at most 8 times per turn) | — |

Any other non-zero exit is shown as a warning and does not block. `matcher` is
a regex that must match the whole tool name (`bash`, `mcp__server__tool`); it
applies to `PreToolUse` and `PostToolUse`, and an omitted matcher or `*`
matches every tool. The Claude Code shape `{ "matcher": ..., "hooks": [{
"type": "command", "command": ... }] }` works too. Hooks run in the session's
working folder with `FREEHOLD=1`, `FREEHOLD_SESSION_ID` and
`FREEHOLD_PROJECT_DIR` set; default timeout 60 s. `--no-hooks` turns them off
for a run.
