# Skills are offered to the model

Source: docs/skills.md

- Skills are read from `~/.claude/skills`, `~/.freehold/skills`, and `.claude/skills` / `.freehold/skills` in each folder from the repo root down to the current folder.
- Skill folders above the repo root are not read.
- When two folders have a skill with the same name, the later folder wins.
- The model's first message gives each skill's name, description and the path of its `SKILL.md`.
