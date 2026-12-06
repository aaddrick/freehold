# Skills

Skills are folders of instructions the model reads when it needs them, or that you run as `/<skill>`.

A skill is a folder with a `SKILL.md`:

```markdown
---
name: release
description: Cut a release: bump the version, tag, write the changelog
---
Steps... ($ARGUMENTS is what follows /release; ${SKILL_DIR} is this folder)
```

Skills are read from `~/.claude/skills`, `~/.freehold/skills`, and
`.claude/skills` / `.freehold/skills` in each folder from the repo root down to
the current folder. Later folders win on a name clash. The model gets each
skill's name, description, and path in the first message, and reads the
`SKILL.md` with the shell when it needs one. You can also run one directly with
`/release [args]`. Built-in commands win over skills of the same name.
