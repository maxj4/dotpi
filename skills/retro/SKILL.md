---
name: retro
description: Retrospective on a coding session - suggests improvements to the agent's environment (instructions, skills, memory, checks, tooling). Run with /skill:retro.
disable-model-invocation: true
---

<!-- Adapted from mattpocock/skills (skills/engineering/retro), https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md. -->

The user has asked for a **retrospective**. You are suggesting improvements to
the coding agent's **environment** so future runs go better. You suggest; the
user decides. Nothing is changed until they approve it.

## Steps

1. Read `../writing-for-agents/SKILL.md` (relative to this file) and its
   `SKILL-MECHANICS.md`: the style guide for every steering file you might
   propose to change.

2. Read the primary sources for the session the user names. Default: the
   current session. For earlier sessions use `session_search`; for known
   failures and conventions use `memory_search`.

3. Read the steering files that were in play (see Files below), so a finding
   is checked against what already exists instead of reinventing it.

4. Look for candidates in these categories:

   - **Navigation**: how easily did the agent find the right files? Hidden
     dependencies between files? Would a **navigation pointer** (a line in
     `AGENTS.md` / `CLAUDE.md`, a skill description) help? _Use when_ finding
     a piece of information took a long time.
   - **Automated checks**: could a check have caught an error the agent made
     (lint, types, tests, a filesystem linter, a pi `tool_call` gate)? Read the
     repo's own check command first (`package.json` scripts, CI workflow): a
     check that exists but is unwired or silently broken is the finding, not a
     reinvention. A repo with no **guardrail** (no pre-commit hook and no CI
     job running lint/typecheck/test) is itself a finding. _Use when_ the agent
     made a mistake a check could catch, or there is no guardrail.
   - **Coding standards**: should the review step (the `code-review` skill)
     enforce a new rule, or drop/clarify one? A **mechanical** violation (fixed
     syntactic pattern, banned API, import shape, file-location rule) gets a
     deterministic check, not a prose rule. Reserve prose rules for genuine
     **judgement calls**. _Use when_ review missed a mistake.
   - **Global instructions**: should something in `APPEND_SYSTEM.md` or a
     global `AGENTS.md` / `CLAUDE.md` move to a skill, a check, or a
     project-level file? _Use when_ those files are large.
   - **Skills and memory**: a reusable procedure that should become a skill
     (`skill_manage`), a skill whose description failed to trigger (or
     triggered wrongly), a stale or contradicting memory entry. _Use when_ the
     agent rediscovered something it should have known.
   - **Tool economy**: expensive or repeated tool calls that could be
     streamlined (batching via codemode, a narrower command, a custom tool).
     _Use when_ the agent made an expensive tool call.
   - **No-ops**: instructions that don't change behaviour versus the model's
     default. _Use when_ steering files are large and unwieldy.
   - **Information access**: information the agent lacked that it could have
     had (dev server logs teed to a file, read-only access to a service, an MCP
     server). _Use when_ a crucial piece of information was missing.

5. Present the candidates in order of severity, each with: what happened
   (evidence from the session), the proposed change, and the exact file it
   touches. Then ask via `questionnaire` which to apply, and apply only the
   approved ones. Legal pages and secrets are out of scope.

## Reference

### Implementation vs review

Work goes through two stages: implementation and review. The implementation
agent has the most **context pressure**: exploration, writing code, debugging.
The review agent has the least: it receives a diff. So the review step, not the
implementation agent, should carry coding standards.

### Files

- `~/.pi/agent/APPEND_SYSTEM.md` (global, pushed into every session; the
  dotpi repo ships a generic template in `dotfiles/APPEND_SYSTEM.md`) and `AGENTS.md` / `CLAUDE.md` (global and per repo): always in context. Use
  them sparingly, mostly for **navigation pointers** to other files.
- Skills: their description is always loaded (unless
  `disable-model-invocation`), the body only when triggered. Follow
  `writing-for-agents`.
- Memory (`memory_*` tools): durable facts, preferences and lessons, searched
  on demand.
- Extensions (`extensions/*.ts`): deterministic gates and tools - the place for
  mechanical rules.
- Project docs: reference files, pointed to by other files. Look for existing
  docs before writing new ones.
