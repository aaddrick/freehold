# A Release run waits for npm before checking the published package

Source: issue #38

- After publishing, the Release run installs the new version from npm and checks that it runs and reports that version, before it tags, releases and announces it.
- If npm takes a few minutes before the new version can be installed, the run keeps trying for up to 10 minutes, and once it installs, the run goes on to tag, release and announce in the same run.
- Each install attempt that fails says why, with npm's answer.
- If the published version still can't be installed, or doesn't run, the run fails saying why.
