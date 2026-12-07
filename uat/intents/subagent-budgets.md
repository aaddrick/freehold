# Sub-agents count against their parents' budgets

Source: docs/agents.md, docs/running.md

- A sub-agent's cost counts in its parent's meter, and in every session above that.
- A sub-agent refuses to start, with exit code 3, once a budget above it is used up.
