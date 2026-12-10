---
name: tdd
description: Test-driven development reference. Use when building features or fixing bugs test-first, when the user mentions "red-green-refactor" or TDD, when writing integration tests, or when reviewing whether existing tests are worth keeping. Covers what a good test is, seams (where tests go), the three anti-patterns, and the rules of the loop.
---

<!-- Adapted from mattpocock/skills (skills/engineering/tdd), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

# Test-Driven Development

TDD is the red -> green loop. This skill is the reference that makes that loop
produce **tests worth keeping**: what a good test is, where tests go, the
anti-patterns, and the rules of the loop.

Every section applies on every cycle - consult them *before and during* the
loop, not after.

Before writing tests, orient in the project's own vocabulary: read
`AGENTS.md` / `CLAUDE.md` / `CONTEXT.md` (whichever exist) and any ADRs in the
area you're touching, so test names and interface vocabulary match the domain
language already in use. For a large file under test, `rg` its exports and
read only the relevant ranges rather than the whole file.

## What a good test is

Tests verify **behavior through public interfaces**, not implementation details.
Code can change entirely; tests shouldn't.

A good test reads like a specification - `"user can checkout with valid cart"`
tells you exactly what capability exists - and survives refactors because it
doesn't care about internal structure.

See [tests.md](tests.md) for good/bad examples and [mocking.md](mocking.md) for
mocking guidelines.

## Seams - where tests go

A **seam** is the public boundary you test at: the interface where you observe
behavior without reaching inside. Tests live at seams, never against internals.

Choose the narrowest public seam that proves the requested behavior. When the
request or existing project conventions already identify that seam, proceed
without ceremony. Ask with the `questionnaire` tool only when multiple materially different seams
would change scope, test cost, or the public contract.

You can't test everything. Resolve meaningful seam choices up front so testing
effort lands on critical paths and complex logic instead of every edge case.

## Anti-patterns

- **Implementation-coupled** - mocks internal collaborators, tests private
  methods, or verifies through a side channel (querying the database instead of
  using the interface). **The tell:** the test breaks when you refactor but
  behavior hasn't changed.
- **Tautological** - the assertion recomputes the expected value the way the code
  does (`expect(add(a, b)).toBe(a + b)`, a snapshot derived by hand the same way,
  a constant asserted equal to itself), so it passes by construction and can
  never disagree with the code. **Expected values must come from an independent
  source of truth** - a known-good literal, a worked example, the spec.
- **Horizontal slicing** - writing all tests first, then all implementation. Bulk
  tests verify *imagined* behavior: you test the *shape* of things rather than
  user-facing behavior, the tests go insensitive to real changes, and you commit
  to test structure before understanding the implementation. Work in **vertical
  slices** instead - one test -> one implementation -> repeat, each test a
  **tracer bullet** that responds to what the last cycle taught you.

## Rules of the loop

- **Red before green.** Write the failing test first, then only enough code to
  pass it. Don't anticipate future tests or add speculative features.
- **Confirm red is red for the right reason.** A test that fails because of a
  typo or a missing import is not a red step.
- **One slice at a time.** One seam, one test, one minimal implementation per
  cycle.
- **Refactoring is not part of the loop.** It belongs to the review stage (see
  the `code-review` skill and the `code-smells` baseline), not the red -> green
  implementation cycle.

## Verifying the cycle

Run the project's own test command (`npm test`, `pnpm test`, `vitest run`,
`pytest`, `go test ./...` - check `package.json`/`Makefile` first, don't guess).
Between cycles, run `lens_diagnostics` with `source="lsp"`, `scope="paths"`, and
the changed paths to catch type/lint breakage the test runner won't surface.
