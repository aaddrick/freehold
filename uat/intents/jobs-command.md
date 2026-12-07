# /jobs and the jobs footer

Source: docs/keys-and-commands.md, README.md

- The footer shows how many background jobs are running.
- `/jobs` lists the background jobs with their status, process group and log file.
- `/jobs kill ID` sends SIGTERM to the job's process group, then SIGKILL after 3 s if anything in it is still running.
- `/jobs kill all` stops every running job.
