# Project instructions

## Changelog

Every user-facing change (new or changed extension, skill, prompt, theme,
config, behavior fix) adds a line under `## [Unreleased]` in `CHANGELOG.md`,
in the same PR as the change. Keep security entries generic (no bypass
details). Do not bump the version in feature PRs; releases go through
`npm run release` (see `docs/releasing.md`).
