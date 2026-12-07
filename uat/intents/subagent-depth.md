# Sub-agents nest only so deep

Source: docs/agents.md, docs/running.md

- A sub-agent refuses to start past `max_agent_depth`, with exit code 3; the default allows two levels of sub-agents.
- `max_agent_depth: 0` turns sub-agents off.
