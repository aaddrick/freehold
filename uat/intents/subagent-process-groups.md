# Killing a sub-agent leaves its own sub-agents to stop by themselves

Source: docs/agents.md

- Esc or a command timeout kills a sub-agent's process group, but not its own sub-agents, which run in their own groups and stop themselves once their parent is gone.
