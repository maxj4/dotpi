---
name: plan-review
description: Independent review of a stored implementation plan (markdown) before work starts, covering cost-explosion risk, production and customer risk, SaaS best practice, conversion/UX and plan quality, followed by a review-refine cycle. Use when the user asks to review, challenge, sanity-check or refine a plan, or wants a second opinion on a plan before implementation.
---

# Plan Review

Reviews a plan file, not code. For code or diffs use the code-review skill.

## Workflow

1. Read the plan file and the project instructions (`AGENTS.md`) plus the documents the plan refers to. Do not review from memory of earlier sessions.
2. Get an independent opinion from a fresh-context, read-only `reviewer` subagent. Give it the brief below. If subagents are unavailable, do the review yourself and say so.
3. Verify each reviewer finding against the plan and the code before passing it on; drop findings that are wrong and say which ones you dropped and why.
4. Present the findings in the format below, each with a concrete recommended change to the plan.
5. Ask which findings to adopt with the `questionnaire` tool (one tab per finding, recommendation first). Edit the plan file only for approved findings and record owner decisions in the plan, including findings the owner rejected, so they are not raised again.
6. Repeat on request. Stop when the owner is satisfied or a second round brings no new CRITICAL or WARNING findings.

## Reviewer brief

Pass the reviewer: the plan path, the working directory, the relevant project rules, the checklist below, decisions the owner has already made (not to be reopened), a read-only boundary, and the findings format. Add scope and size limits: the plan plus only the code paths it names, an effort hint (about 20-30 tool calls, batching independent reads/greps in one turn), at most ~15 findings ranked by severity, no restating of the plan, ~1-2k tokens (long material to a file, return the path).

## Checklist

**Cost explosion**
- Anything a user or attacker can repeat without limit that costs money: storage growth, egress and downloads, image/video processing, function invocations and duration, queue or cron retries, emails, third-party API calls.
- Missing quotas, size limits, rate limits, batch bounds or lifecycle/expiry rules; unbounded loops or retries; no alerting or budget cap.
- Free-tier abuse: what can a non-paying user consume?

**Production and customer risk**
- Breaking changes to live customer flows; data migrations without dry run, backup or rollback; irreversible steps.
- Deploy order across components (database, workers, app) and feature flags; what happens to jobs or sessions in flight during the deploy.
- Security and privacy: auth and scope checks, secrets, personal data, deletion and export duties.
- Public claims: does the plan change behavior that legal pages, FAQ or marketing describe? Legal text itself is never changed without the owner's approval.

**SaaS best practice**
- Payment and webhook idempotency, failure and refund paths, entitlement checks on the server.
- Observability: how will a failure be noticed? Support burden for a one-person operation.
- Simpler alternative: can the goal be reached with less scope or an existing mechanism?

**Conversion and UX**
- Added friction in signup, payment and first use; mobile behavior; clear errors and empty states; wording consistent with the product's language.
- Does the plan state how success is measured?

**Plan quality**
- Batches are small, independently reviewable and each leaves production working; each names its checks and manual owner steps (env vars, dashboards, migrations).
- Open questions and assumptions are explicit; nothing important is decided silently.

## Findings format

```markdown
## CRITICAL (N)
| ID | Finding | Evidence (plan section / file) | Recommended plan change |
|---|---|---|---|

## WARNING (N)
| ID | Finding | Evidence | Recommended plan change |
|---|---|---|---|

## NOTES (N)
| ID | Finding | Evidence | Action needed? |
|---|---|---|---|

## Questions for the owner
```

CRITICAL: likely money loss, data loss, broken customer flow, legal exposure. WARNING: real risk with a workaround or lower likelihood. NOTE: optional improvement. Rate by real-world likelihood and impact for this product, not by theoretical possibility.
