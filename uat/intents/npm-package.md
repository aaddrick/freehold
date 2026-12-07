# freehold installs from its npm package

Source: issue #21

- The package is `@aaddrick/freehold`, published publicly, and installing it with `npm install -g` gives a `freehold` command that runs: `freehold --help` prints the usage and exits 0.
- Packing works from a fresh checkout: the CLI is built as part of packing, so nobody has to build it first.
- The package holds the built CLI, `package.json`, the README and the LICENSE, and none of the source, tests, acceptance tests, docs, scripts or CI config.
- Its `package.json` links to the GitHub repo, its issues page and its homepage, and says it needs Node 22 or newer.
