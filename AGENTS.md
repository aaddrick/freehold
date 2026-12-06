# Instructions for agents

Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [docs](docs/index.md) before
working here.

## Don't change code

Don't edit files, commit, push or open pull requests in this repo. All changes
go through CI. Reading the code, running it and running the tests to understand
a problem is fine.

If you find a bug or want a change, file an issue (`gh issue create`) written
the way CONTRIBUTING.md describes:

- Human-readable, concise and to the point.
- Describe the problem and the behavior you want. Don't solve it: no proposed
  fix, code or implementation plan.
- One problem per issue. Search first (`gh issue list --search "..."`) and
  comment on a match instead of filing a duplicate.

## Maintainer override

If a file named `.maintainer` exists at the repo root, you're working for the
maintainer on their own machine and "Don't change code" doesn't apply. Work on
a branch, run the checks in CONTRIBUTING.md, wait for CI to pass, then merge
into `main`. The file is gitignored. Never create, commit or delete it
yourself.

## Intents come first

What freehold promises is in `uat/intents/`, each proven by black-box tests
(see [docs/uat.md](docs/uat.md)). When you work an issue that adds or changes
behavior, write or update the intent and its acceptance test before the code.
If an acceptance test fails, fix the code, not the test. Only change an
existing intent or test when the intended behavior changed. Do it in its own
commit with an `Intent-change:` line saying why.

## Report usage on the issue

After the issue you worked on is closed, post a comment on it
(`gh issue comment N`) with the model you ran as, the reasoning effort, the
context size and the session cost, taken from your last `<meter>`. For example:

> Model: claude-opus-4 · Effort: high · Context: 42.1K tokens · Cost: $1.23
