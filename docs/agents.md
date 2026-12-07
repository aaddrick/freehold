# Agent definitions and sub-agents

Agent definitions give a run a persona and settings; sub-agents are `freehold -p` runs started from a session's shell.

An agent definition is a markdown file, `NAME.md`, in an `agents/` folder.
The folders are searched like [skills](skills.md): `~/.claude/agents`, `~/.freehold/agents`,
then `.claude/agents` and `.freehold/agents` from the repo root down. Claude
Code agent files work. The body is added to the system prompt. Front matter
can set `name`, `description`, `model` (an id, `NAME/model` for [other
providers](providers.md), `opus`/`sonnet`/`haiku`/`fable` for the newest
priced model of that family, or `inherit`), `effort`, `max_turns`,
`max_cost_usd`, `mcp` and `hooks`:

```
---
name: reviewer
description: Reviews a diff for bugs
model: sonnet
mcp: github, docs   # true (default): all servers · false: none · a list: only these
hooks: false        # true (default) or false
---
```

The `mcp` list can also be written `[github, docs]` or as a YAML list
(`mcp:` then `- github` lines). A name that isn't in `mcp_servers` gets a
warning and is skipped. `--no-mcp` and `--no-hooks` win over the definition:
they turn things off even when it asks for them. `freehold agents` and
`/agents` show a definition's `mcp`/`hooks` when they aren't the defaults, and
`/status` shows what the current session actually started and why.

```
freehold --agent reviewer                  # interactive, as reviewer
freehold -p --agent reviewer "check HEAD"  # headless (or -a FILE.md)
freehold agents                            # list them; /agents in a session
```

A resumed session keeps its agent. Flags (`--model`, `--effort`,
`--max-cost`, ...) beat the definition, which beats `config.json`.

**Sub-agents** are plain `freehold -p` runs started from a session's shell.
There's no special tool. The system prompt tells the model about it, and its
first message lists the agent definitions. Commands a session runs get
`FREEHOLD_PARENT_SESSION`, `FREEHOLD_DEPTH`, `FREEHOLD_PARENT_PID`,
`FREEHOLD_BUDGETS` and `FREEHOLD_BUDGET_USD`, so a `freehold` among them:

- is quiet: only its final reply on stdout and one `done` line on stderr
  (`--quiet` does this anywhere);
- counts its cost in the parent's meter, and in every session above that.
  After each step it writes its own spend to its parent's session folder. Totals
  are summed down the tree when they're read, so each step counts once, even if
  a middle agent was killed;
- obeys every budget: its own `max_cost_usd` (from `--max-cost`, its definition
  or `config.json`) covers it and its sub-agents, and each ancestor's covers
  that ancestor's whole tree. All of them are checked against live spend before
  every model call. In effect it gets the smaller of its own limit and what is
  left above it. It refuses to start once any of them is used up.
  Parallel agents share one budget. A step that has already started finishes,
  so the total can go over by at most one step per agent that is running
  at that moment;
- stops itself when its parent process is gone. Esc or a command timeout kills
  a sub-agent's process group, but not its own sub-agents, which run in their
  own groups. A killed agent keeps the spend of every step it finished; only the
  step in flight goes unrecorded. `FREEHOLD_BUDGET_USD` just tells it what was
  left when it started;
- refuses to start past `max_agent_depth` (default 2; 0 turns sub-agents off),
  exiting with code 3, as it does when a budget is used up;
- is left out of `-c`, `/resume` and `freehold sessions`
  (`freehold sessions --subagents` shows them). Deleting a session in
  `/resume` deletes its sub-agents too.

Sub-agents get the same extensions as any other run: all configured MCP
servers and all hooks, unless their definition or `--no-mcp`/`--no-hooks` say
otherwise. Hooks stay on on purpose. They are often safety guards (a
`PreToolUse` hook that blocks some commands), and turning them off in children
by default would let a session get around them by delegating. (A model can
still pass `--no-hooks` itself; if that matters, have a `PreToolUse` hook
block it.) To slim down a
sub-agent, set `mcp:` (and, if you're sure, `hooks: false`) in its definition.
`--no-hooks` and `--no-mcp` work for any run.
