# CI runs a job again when no runner picked it up

Source: issue #35

- When GitHub cancels a CI job because no runner ever picked it up, CI runs that job again on its own. If the retry passes, the run ends green and its commit can be released.
- A job that started and then failed, timed out or was cancelled isn't run again, and the run stays failed.
- A run is tried at most three times. If no runner picks the job up by then, the run stays failed.
- A run that passed, or was cancelled as a whole, is left alone.
