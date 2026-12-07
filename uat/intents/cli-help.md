# --help lists the command-line forms and options

Source: README.md, docs/running.md

- `freehold --help` (or `-h`) prints the usage on stdout and exits 0 without starting a session.
- It lists every command-line form (`-c`, `--resume ID`, `-p "task"`, `-p -`, `--json`, `sessions`, `agents`) and every option (`-m`, `-e`, `-C`, `-a`, `--no-mcp`, `--no-hooks`, `-q`, `--max-turns`, `--max-cost`).
- An unknown command or option prints the usage on stderr and exits 2.
