# Background jobs

Source: docs/background-jobs.md

- A bash call with `run_in_background: true` returns at once with the job id, its log file (`~/.freehold/sessions/<id>/jobs/<n>.log`) and its process group id.
- The job's stdout and stderr both go to its log file.
- When a job ends, the model gets a note with its exit code, run time and last lines, along with its next tool result.
- A job that ends while the model is idle doesn't start a turn; the note comes with the user's next message.
- The model can stop a job, and everything it started, with `kill -TERM -PGID`.
