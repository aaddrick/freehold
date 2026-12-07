# Sub-agents count against their parents' budgets

Source: docs/agents.md, docs/running.md

- A sub-agent's cost counts in its parent's meter, and in every session above that.
- A sub-agent refuses to start, with exit code 3, once a budget above it is used up.
- A killed sub-agent keeps the spend of every step it finished; only the step in flight goes unrecorded.
- A sub-agent's own `max_cost_usd` (`--max-cost`) covers it and its sub-agents.
- Each ancestor's `max_cost_usd` covers that ancestor's whole tree and is checked against live spend before every model call, so a sub-agent in effect gets the smaller of its own limit and what is left above it.
- Parallel sub-agents share one budget: together they go over it by at most one step per agent running.
