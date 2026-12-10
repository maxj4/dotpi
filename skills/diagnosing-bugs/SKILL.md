---
name: diagnosing-bugs
description: Diagnosis loop for hard bugs and performance regressions - build a red-capable feedback loop first, then reproduce, hypothesise, instrument, fix. Use when the user says "diagnose" / "debug this", or reports something broken, throwing, failing, flaky or slow.
---

<!-- Adapted from mattpocock/skills (skills/engineering/diagnosing-bugs), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

# Diagnosing Bugs

A discipline for hard bugs. Skip phases only when explicitly justified, and say
which phase you skip and why.

When exploring the codebase, read `AGENTS.md` / `CLAUDE.md` and any project
docs or ADRs in the area you're touching (whichever exist) to get the domain
vocabulary and module layout.

## Safety

- **Redact every secret** in commands, outputs and captured artifacts: write
  `<REDACTED>` in its place. Build loops against env vars so credentials stay
  in the environment. Never read `.env*` files; use `env_keys` to see which
  variables are set. Captured artifacts carry auth headers: quote only the
  lines that carry the signal. If the redacted output is not enough, say so and
  ask the user.
- **Loops run locally or against dev/staging**, never against production data
  or production services. Temporary production instrumentation needs the
  user's explicit permission.

## Phase 1: Build a feedback loop

**This is the skill.** Everything else is mechanical. If you have a **tight**
pass/fail signal for the bug (one that goes red on _this_ bug), you will find
the cause; bisection, hypothesis-testing and instrumentation all just consume
it. If you don't have one, no amount of staring at code will save you.

Spend disproportionate effort here. **Be aggressive. Be creative. Refuse to
give up.**

### Ways to construct one, in roughly this order

1. **Failing test** at whatever seam reaches the bug: unit, integration, e2e.
2. **Curl / HTTP script** against a running dev server. Run long-lived dev
   servers in tmux (see the `tmux-long-running-processes` skill), since plain
   `bash` calls are killed after their timeout.
3. **CLI invocation** with a fixture input, diffing stdout against a
   known-good snapshot.
4. **Headless browser script** that drives the UI and asserts on
   DOM/console/network: the Playwright MCP tools (`mcp__playwright` via
   codemode), the project's own Playwright setup, or the
   `headless-chrome-cdp-screenshots` skill.
5. **Replay a captured trace.** Save a real network request / payload / event
   log to disk (redacted); replay it through the code path in isolation.
6. **Throwaway harness.** Spin up a minimal subset of the system (one service,
   mocked deps) that exercises the bug code path with a single function call.
7. **Property / fuzz loop.** If the bug is "sometimes wrong output", run 1000
   random inputs and look for the failure mode.
8. **Bisection harness.** If the bug appeared between two known states
   (commit, dataset, version), automate "boot at state X, check, repeat" so you
   can `git bisect run` it.
9. **Differential loop.** Run the same input through old vs new version (or
   two configs) and diff outputs.
10. **Human-in-the-loop script.** Last resort, when a human must click. Copy
    `scripts/hitl-loop.template.sh` (next to this file), edit the steps, and
    give the user a single-line command to run it in **their own terminal**
    (your `bash` tool has no TTY). The script writes the captured answers to a
    file you then read.

Build the right feedback loop, and the bug is 90% fixed.

### Tighten the loop

Treat the loop as a product. Once you have _a_ loop, **tighten** it:

- Faster? (Cache setup, skip unrelated init, narrow the test scope.)
- Sharper signal? (Assert on the specific symptom, not "didn't crash".)
- More deterministic? (Pin time, seed RNG, isolate filesystem, freeze
  network.)

A 30-second flaky loop is barely better than no loop; a 2-second deterministic
one is a debugging superpower.

### Non-deterministic bugs

The goal is not a clean repro but a **higher reproduction rate**. Loop the
trigger 100x, parallelise, add stress, narrow timing windows, inject sleeps. A
50%-flake bug is debuggable; 1% is not, so keep raising the rate until it is.

### When you genuinely cannot build a loop

Stop and say so explicitly. List what you tried. Ask the user (via
`questionnaire`) for one of: (a) access to an environment that reproduces it,
(b) a redacted captured artifact (HAR file, log dump, screen recording with
timestamps), or (c) permission to add temporary instrumentation where it
reproduces. Do **not** proceed to hypothesise without a loop.

### Completion criterion: a tight loop that goes red

Phase 1 is done when you can name **one command** (script path, test
invocation, curl) that you have **already run at least once** (show the
invocation and its redacted output), and that is:

- [ ] **Red-capable**: drives the actual bug code path and asserts the
      **user's exact symptom**, so it goes red on this bug and green once
      fixed. Not "runs without erroring".
- [ ] **Deterministic**: same verdict every run (flaky bugs: a pinned, high
      reproduction rate).
- [ ] **Fast**: seconds, not minutes.
- [ ] **Agent-runnable**: you can run it unattended; a human only via the
      human-in-the-loop script.

If you catch yourself reading code to build a theory before this command
exists, **stop: jumping straight to a hypothesis is the exact failure this
skill prevents.** No red-capable command, no Phase 2.

## Phase 2: Reproduce + minimise

Run the loop. Watch it go red.

Confirm:

- [ ] It produces the failure mode the **user** described, not a nearby
      different failure. Wrong bug = wrong fix.
- [ ] It reproduces across multiple runs (or at a high enough rate).
- [ ] You captured the exact symptom (error message, wrong output, timing) so
      later phases can verify the fix.

### Minimise

Shrink the repro to the **smallest scenario that still goes red**. Cut inputs,
callers, config, data and steps **one at a time**, re-running the loop after
each cut, and keep only what's load-bearing.

A minimal repro shrinks the hypothesis space in Phase 3 and becomes the clean
regression test in Phase 5.

Done when **every remaining element is load-bearing**: removing any one makes
the loop go green. Do not proceed until you have reproduced **and** minimised.

## Phase 3: Hypothesise

Generate **3-5 ranked hypotheses** before testing any of them. A single
hypothesis anchors on the first plausible idea.

Each must be **falsifiable**: state the prediction it makes.

> "If <X> is the cause, then <changing Y> will make the bug disappear /
> <changing Z> will make it worse."

If you cannot state the prediction, the hypothesis is a vibe: discard or
sharpen it.

**Show the ranked list to the user before testing**, then ask via
`questionnaire` whether to proceed with this ranking (options: proceed as
ranked, re-rank / rule some out, add context). The user often has domain
knowledge that re-ranks instantly ("we just deployed a change to #3"). Wait
for the answer.

## Phase 4: Instrument

Each probe maps to a specific prediction from Phase 3. **Change one variable
at a time.**

Tool preference:

1. **Debugger / REPL inspection** if the environment supports it.
2. **Targeted logs** at the boundaries that distinguish hypotheses.
3. Never "log everything and grep".

**Tag every debug log** with a unique prefix, e.g. `[DEBUG-a4f2]`, so cleanup
is a single grep. Never log secrets or personal data, even temporarily.

**Performance regressions:** logs are usually wrong. Establish a baseline
measurement (timing harness, `performance.now()`, profiler, query plan), then
bisect. Measure first, fix second.

## Phase 5: Fix + regression test

Write the regression test **before the fix**, but only if there is a
**correct seam** for it (see the `tdd` skill for seams).

A correct seam exercises the **real bug pattern** as it occurs at the call
site. If the only available seam is too shallow (single-caller test when the
bug needs multiple callers, a unit test that can't replicate the triggering
chain), a test there gives false confidence.

**If no correct seam exists, that itself is a finding.** Report it: the
architecture is preventing the bug from being locked down.

If a correct seam exists:

1. Turn the minimised repro into a failing test at that seam.
2. Watch it fail. If you forced the red by mutating code or a fixture, `diff`
   against a pristine copy to prove the mutation landed.
3. Apply the fix, kept as narrow as the bug.
4. Watch it pass.
5. Re-run the Phase 1 loop against the original (un-minimised) scenario.

## Phase 6: Cleanup

Required before declaring done:

- [ ] Original repro no longer reproduces (re-run the Phase 1 loop)
- [ ] Regression test passes (or the missing seam is reported)
- [ ] All `[DEBUG-...]` instrumentation removed (`rg` the prefix)
- [ ] Throwaway harnesses and copied scripts deleted (or moved to a clearly
      marked debug location the user agreed to)
- [ ] Final summary states the root cause (the hypothesis that held), the
      fix, and which checks you actually ran. Reuse it for the commit / PR
      message when the user asks for one.

## Pairs well with

- `tdd` skill - seams and regression tests for Phase 5
- `code-review` skill - review the fix before it ships
