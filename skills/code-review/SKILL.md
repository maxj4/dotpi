---
name: code-review
description: Structured, read-only code review of a diff, branch, PR or named files, with findings rated by severity and fixes applied only after approval. Use when the user asks for a code review, a second opinion, a review loop, a pre-merge check, or to verify and rate external review comments (e.g. automated PR reviews).
---

# Code Review

Use this skill when the user asks for a review, a second opinion, or a review loop.

## Review workflow

1. Establish the review scope with `git diff --name-only` or the files named by the user.
2. Inspect the repository instructions, relevant files, and current branch/status.
3. Run the validation commands listed in the project's instructions (`AGENTS.md`); prefer a single check script when the project has one. Do not invent a test command when none exists.
4. When the user supplies external review comments, verify each claim against the actual code before rating it; do not repeat unverified claims.
5. Use a governed, fresh-context, read-only `subagent` reviewer when an independent review is useful. Do not invoke `pi --print`, an uncontrolled CLI agent, or a mutation-capable worker as a fallback.
6. Present findings grouped by severity:
   - **CRITICAL**: security, data loss, broken production behavior, or release blockers.
   - **WARNING**: correctness, reliability, performance, or maintainability risks.
   - **NOTE**: non-blocking improvements or observations.
7. Present the full findings list in chat, then ask once with the `questionnaire` tool whether to fix all findings, only some, or one at a time (recommended action first; add a tab for a finding that needs its own decision). Never edit solely because a reviewer suggested it.
8. Apply only explicitly approved fixes; pause for confirmation after each one only if the user chose one at a time. Rerun targeted validation and review the resulting diff.
9. Stop when the user is satisfied, the review is clean, or the same issue cycles twice. Report the cycle rather than looping forever.

## Reviewer contract

Give the reviewer:

- repository and explicit working directory;
- exact files or diff scope;
- relevant project rules and security contracts;
- commands to run;
- already-resolved findings to ignore;
- a read-only boundary;
- for maintainability findings, the named smell rubric in `../code-smells/SKILL.md`, relative to this skill (cite smells by name instead of vague best practice);
- a concise structured report requirement with size limits: findings only, at most ~15 ranked by severity, no restating of the code, ~1-2k tokens; long material goes to a file and only its path is returned;
- an effort hint (about 20-30 tool calls), and the instruction to batch independent reads/greps in one turn and prefer grep plus ranged reads over full-file reads.

The parent retains authority over interpretation, edits, acceptance, and publication. Do not ask the reviewer to commit, switch branches, deploy, or change files.

## Findings format

```markdown
## CRITICAL (N)
| ID | Finding | Evidence | Suggested action |
|---|---|---|---|

## WARNING (N)
| ID | Finding | Evidence | Suggested action |
|---|---|---|---|

## NOTES (N)
| ID | Finding | Evidence | Action needed? |
|---|---|---|---|
```

Always distinguish confirmed defects from questions requiring owner decisions.
