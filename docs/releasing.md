# Releasing

## Changelog entries

Every user-facing change adds a line under `## [Unreleased]` in
`CHANGELOG.md`, in the same PR as the change. Keep security entries generic
(no bypass details). Feature PRs never bump the version.

The `Changelog` workflow fails PRs that touch `extensions/`, `skills/`,
`prompts/`, `themes/` or `dotfiles/` without changing `CHANGELOG.md`. Label
the PR `no-changelog` to skip it for changes that aren't user-facing.

## Release PR

From a clean, up-to-date `main`:

```bash
npm run release -- patch --dry-run
npm run release -- patch
```

`patch`, `minor`, `major` or an explicit `X.Y.Z`. The script:

- checks: on `main`, no uncommitted changes, equal to `origin/main`, `gh`
  logged in, tag and `release/vX.Y.Z` branch don't exist yet, `[Unreleased]`
  is not empty
- bumps `package.json` and `package-lock.json`, updates the install pins in
  `README.md`, renames `## [Unreleased]` to `## [X.Y.Z] - YYYY-MM-DD` and adds
  a new empty `## [Unreleased]`
- after `y`: commits `Release X.Y.Z` on `release/vX.Y.Z`, pushes the branch and
  opens the PR with the changelog section as body

It never pushes to `main`. If a step fails it prints how to start over.

## After merge

`.github/workflows/release.yml` is started by hand after the release PR is merged (Actions → Release → Run
workflow, branch `main`). Nothing runs on ordinary pushes to `main`:

1. `detect` reads the `package.json` version and finds the release commit
   (the last commit on `main`'s first-parent line that changed the version,
   i.e. the merge commit of the release PR). Nothing happens if the GitHub
   release `vX.Y.Z` exists and npm already has the version. It fails if the
   tag `vX.Y.Z` points to a different commit or `CHANGELOG.md` has no section
   for the version.
2. `publish` waits for approval in the `npm` environment (Actions run →
   "Review deployments" → Approve). It then checks out the release commit,
   runs `npm ci`, typecheck and tests, `npm publish` via trusted publishing
   (OIDC, with provenance, no token) and `gh release create vX.Y.Z`, which also
   creates the tag. Steps that are already done are skipped.

If a run fails, fix the cause and use "Re-run failed jobs" or start the
workflow again. Both publish the release
commit, not later `main` commits.

## One-time setup

Do these in this order, right before the first automated release (a new npm
trusted publisher expires if it isn't used within 2 days):

1. GitHub → Settings → Environments → New environment `npm`: required
   reviewer `maxj4`, deployment branches: selected branches, `main` only.
   Create it before a release reaches `main`: a job that names a missing
   environment creates it without protection.
2. npmjs.com → `@maxj4/dotpi` → Settings → Trusted publisher → GitHub
   Actions: owner `maxj4`, repository `dotpi`, workflow `release.yml`,
   environment `npm`, and under allowed actions enable `npm publish` (new
   configurations only allow `npm stage publish` by default).
3. After one successful automated publish (optional): npm package settings →
   publishing access → require 2FA and disallow tokens.

## Manual fallback

While tokens are still allowed on npm, a release can be published by hand on
the release PR's merge commit (if `main` has moved on, use
`git switch --detach <merge-sha>` instead of the first line, so the tag
matches the commit the workflow expects):

```bash
git switch main && git pull --ff-only
npm publish
node --experimental-strip-types scripts/changelog-notes.ts X.Y.Z > /tmp/notes.md && gh release create vX.Y.Z --target "$(git rev-parse HEAD)" --title X.Y.Z --notes-file /tmp/notes.md
```
