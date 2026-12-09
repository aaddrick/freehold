# Releases go out daily when something changed

Source: issue #14

- Once a day, if anything has merged into `main` since the last release, a new release goes out: a `vX.Y.Z` tag, a GitHub release, and `@aaddrick/freehold` on npm at that version.
- Days with no changes since the last release make no release.
- Nothing is released from a `main` whose CI hasn't passed.
- A run that had something to release but was held back says so in a way that shows without opening the run, and the run is not reported as a clean pass. A run with nothing to do passes quietly.
- The first release is 0.1.0. After that, a release that closes only bugs or other issues bumps the patch version. One that closes an `enhancement` bumps the minor version. One that closes a `breaking` issue bumps the major version, or the minor version while freehold is below 1.0.
- The release notes list the issues the release closes, by title and number, with new behavior apart from fixes, and the changes that closed no issue.
- Each issue the release closes gets a comment saying which release it shipped in, once.
