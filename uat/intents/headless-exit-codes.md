# Headless exit codes

Source: docs/running.md, issue #20

- 0 when the task finishes.
- 1 on an error or when a limit (such as `--max-turns`) stops the run.
- 2 when the run can't start (an unknown option, an agent that doesn't exist, a model whose provider doesn't exist), without calling a model.
- 130 when interrupted with Ctrl-C (SIGINT).
