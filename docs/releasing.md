# Releasing

Releases are automatic. Once a day the Release workflow
(`.github/workflows/release.yml`) looks at `main`, and if anything merged since
the last release and CI passed on it, it releases. Nobody cuts releases by hand.

A release is:

- `@aaddrick/freehold` on npm at the new version, published from CI with
  provenance,
- a `vX.Y.Z` tag and a GitHub release with notes,
- a "Released in vX.Y.Z" comment on every issue the release closes.

No release happens on a day with no changes, or when CI on `main` failed or is
still running. The next day's run picks it up.

GitHub sometimes cancels a CI job because no runner ever picked it up. macOS
runners are short at times. That isn't a failing test, so the CI retry
workflow (`.github/workflows/ci-retry.yml`) runs those jobs again, up to three
attempts in all, and a run that then passes can be released. A job that ran
and failed or hit its timeout isn't retried: the run stays red.

A day with changes that was held back doesn't pass quietly: the run fails, with
the reason on its summary and in the `::error` annotation, so the Actions page
shows it without anyone opening the run. A day with no changes passes.

## Versions

The version comes from the issues the release closes, found through
`Fixes #N` (or `Closes`, `Resolves`) in its commits:

| The release closes                       | Bump                          |
| ---------------------------------------- | ----------------------------- |
| a `breaking` issue                       | major (minor while below 1.0) |
| an `enhancement` issue                   | minor                         |
| only bugs, other issues, or no issue     | patch                         |

The first release is 0.1.0. So label issues before they're worked: the label
decides the version.

`package.json` in the repo says `0.0.0-development`. The release sets the real
version only in what it publishes, so nothing commits back to `main`. The tags
are the record of what was released.

## Release notes

The notes list the closed issues by title, new behavior (`enhancement`,
`breaking`) first, then fixes, then the commits that closed no issue. Merge
commits aren't listed. Good issue titles make good release notes.

## Running it by hand

Run the workflow from the Actions tab (Release, "Run workflow") to release
without waiting for the schedule. It still releases only if there are changes
and CI passed. Every step skips work that's already done, so a run that failed
partway can simply be run again.

`node scripts/release.mjs plan` shows locally what the next release would be.
It needs `gh` signed in.

## Publishing to npm

The workflow publishes with npm trusted publishing: npm trusts this repo's
`release.yml` workflow, so no npm token is stored anywhere, and each version
on npm links back to the commit and run that built it.

Before it publishes, the workflow asks npm whether it trusts the run. If it
doesn't, the run fails there, with npm's answer and how to set up the trust on
its summary and in the `::error` annotation. Without that check `npm publish`
would carry on with no credentials and fail with a 404.

After publishing, the workflow installs the new version from npm and checks
that `freehold --version` prints it, before it tags, releases and announces.
npm can take a few minutes before a new version installs, so the check keeps
trying for up to 10 minutes, asking npm for fresh package metadata each time,
and logs npm's answer for every attempt that fails. If the version still
can't be installed, or doesn't run, the run fails with the reason on its
summary and in the `::error` annotation; run it again to finish the release.

Trusted publishing can only be set up for a package that already exists, so
0.1.0 was published by hand with 2FA, and the Release workflow then tagged and
announced it. If the trust is ever lost, set it up again on npmjs.com
(@aaddrick/freehold, Settings, Trusted publishing, GitHub Actions:
`aaddrick` / `freehold` / `release.yml`) or with
`npm trust github @aaddrick/freehold --file release.yml --repo aaddrick/freehold --allow-publish`.
