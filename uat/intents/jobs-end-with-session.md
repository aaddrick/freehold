# Background jobs end with their session

Source: docs/background-jobs.md

- Jobs still running when a headless run's final turn ends are killed, and stderr says so.
- In a headless run, a model that stops with jobs still running is reminded once, and can wait for them before its final reply.
- Quitting the TUI kills its running jobs.
- `/new` and `/resume` kill the running jobs of the session being left, and say so.
