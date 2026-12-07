# Background jobs

Long commands (servers, watchers, long builds) can run in the background
while the model keeps working.

## Starting a job

With `run_in_background: true` on a `bash` call, the call returns at once
with:

- a job id,
- the log file, `~/.freehold/sessions/<id>/jobs/<n>.log`, which gets both
  stdout and stderr,
- the process group id.

`Ctrl-B` moves the command that is running to the background, and the model
gets the same result. The output so far stays in the job's log.

## Checking on and stopping a job

The model checks on a job with `tail` on its log file and stops it, with
everything it started, with `kill -TERM -PGID`.

When a job ends, the model gets a note with its exit code, run time and last
lines, along with its next tool result or your next message. A job that ends
while the model is idle doesn't start a turn.

In the TUI, the footer shows how many jobs are running, and `/jobs` lists
them with their status, process group and log file. `/jobs kill ID` or
`/jobs kill all` sends SIGTERM to the process group, then SIGKILL after 3 s
if anything in it is still running.

## When jobs end

Jobs are killed when freehold exits, on `/new` or `/resume`, and when a
headless run's final turn ends (it says so on stderr). In a headless run, a
model that stops with jobs still running is reminded once, and can wait for
them before its final reply.
