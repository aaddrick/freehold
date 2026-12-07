# Contributing to freehold

Changes to freehold start as GitHub issues and land through CI: a branch, all
checks green, then a merge into `main`. Nothing is pushed straight to `main`.

## Writing an issue

Say what's wrong and what you want instead. Leave the fix to whoever picks it up.

- **Title:** the behavior, in plain words. "Esc doesn't stop a running
  sub-agent", not "Fix abort handling".
- **What happens now:** what you did and what you saw. Include the command,
  error or output.
- **What should happen:** the behavior you want.
- **Keep it short.** A few sentences is usually enough.
- **Don't solve it.** No proposed fix, design or code.
- **One problem per issue.** Search open issues first and comment on a match
  instead of filing a duplicate.

An illustrative example:

> **`/jobs` buries running jobs under finished ones**
>
> After a long session `/jobs` lists dozens of finished jobs, and the two still
> running are hard to find.
>
> Running jobs should be listed first.

## Development

Needs Node 22 or newer, and python3 for the TUI tests.

```sh
npm ci
npm run dev         # run the TUI from source
npm run demo        # the TUI against a scripted fake model: no API key, no cost
npm run typecheck
npm test
npm run test:uat    # builds, then the acceptance tests: the built CLI against uat/intents
npm run uat:guard   # checks this branch's changes to existing intents and tests
```

CI runs typecheck and both test suites (which include the build) on Ubuntu and
macOS with Node 22 and 24, plus the contract check. A change merges only when
all of it passes.

## Intents and acceptance tests

What freehold promises lives in `uat/intents/`, and each intent has black-box
tests in `uat/` (see [docs/uat.md](docs/uat.md)). When an issue adds or changes
behavior, its "What should happen" becomes an intent and a test that fails
before the fix. A failing acceptance test means the code is wrong. To change
an existing intent or acceptance test, use a commit of its own, without
`src/`, with an `Intent-change: why` line.

## Commits

Start the subject with the area, then say what changed:
`Jobs: SIGKILL the process group if any member outlives SIGTERM`. Keep each
commit to one change, and put `Fixes #N` in the body when it closes an issue.

Coding agents follow [AGENTS.md](AGENTS.md) too. Among other things, it asks
them to comment on the issue once it's closed with the model, reasoning
effort, context size and cost of the session that worked it.

## Releases

Releases go out on their own once a day when `main` has changed, and the
labels on the issues they close (`bug`, `enhancement`, `breaking`) pick the
version. See [docs/releasing.md](docs/releasing.md).
