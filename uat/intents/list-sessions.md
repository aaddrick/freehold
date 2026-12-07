# Listing sessions

Source: docs/running.md, docs/agents.md, `freehold --help`

- `freehold sessions` lists the sessions started in the current folder, one per line with its id; sessions from other folders aren't listed.
- `freehold sessions --all` lists the sessions from every folder and shows the folder each one belongs to.
- Sub-agent runs are left out of the list; `freehold sessions --subagents` includes them.
