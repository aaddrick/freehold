# Running a skill with /NAME

Source: docs/skills.md, docs/keys-and-commands.md

- In a session, `/NAME args` runs the skill: the model is sent the skill's instructions, with `$ARGUMENTS` replaced by the args and `${SKILL_DIR}` by the skill's folder.
- A built-in command wins over a skill with the same name.
- `/skills` lists the skills with their descriptions.
