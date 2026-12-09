# A Release run that npm won't trust says so

Source: issue #36

- Before it publishes, the Release run checks that npm trusts it to publish `@aaddrick/freehold` through trusted publishing.
- If npm doesn't trust the run, it fails before publishing, saying that trusted publishing isn't in place for the package, what npm answered, and how to set it up. It doesn't end in a 404 from `npm publish`.
- If the run can't get an identity token from GitHub to show npm, it fails saying so, and that the job needs the `id-token: write` permission.
- If npm trusts the run, the check passes without printing the token npm handed back, and publishing goes ahead.
