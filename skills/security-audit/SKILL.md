---
name: security-audit
description: Security and privacy audit of a web application that prioritizes real, consumer-facing issues and mismatches between actual behavior and public claims (privacy policy, GDPR/DSGVO page, FAQ, marketing), verifies findings by running the app where feasible, rates them by real-world criticality and writes them to a markdown file in docs/. Use when the user asks for a security audit, security review, privacy/GDPR check, penetration-style check, or a re-check of earlier audit findings.
---

# Security Audit

For reviewing a single diff use the code-review skill. For dependency advisories use the project's dependency-upgrade procedure if it has one.

## Before starting

1. Ask for or confirm (via the `questionnaire` tool) the scope and a token/cost budget if the user has set one; stay within it and say when it forces you to stop.
2. Read the project instructions and existing security documents (e.g. a security contract, earlier audit findings). Update the existing findings file instead of creating a second one. Items the owner has accepted are listed as accepted, not raised again.
3. Agree on what may be probed. Default: local dev/production build freely; the live site only with safe, read-only requests that touch no customer data. Never send emails, create payments, delete data or run load against production.

## What to look for, in priority order

1. **Issues a real customer or their guests could hit or an outsider could exploit today**: access to other customers' data (IDOR, missing scope checks, guessable IDs), auth and session weaknesses, brute force, unauthenticated or unpaid use of paid resources, exposed files or storage URLs, stored XSS in user content, secrets in client code, logs, emails or third-party metadata.
2. **Mismatches between behavior and public claims**: read the privacy policy, GDPR page, terms, FAQ and marketing claims, then check each concrete promise against the code and the running app (retention and deletion periods, where data is stored, who can see uploads, export/deletion rights, quality or security claims). Report the mismatch; do not rewrite legal text.
3. **Abuse with cost impact**: unbounded uploads, downloads, processing, emails or function calls.
4. **Server and data layer**: database policies and grants, privileged keys, cron and webhook authentication, input validation on file names and paths, error messages leaking internals.
5. **Defense in depth**: headers, dependency advisories, hardening. Keep these short.

## Method

- Verify before reporting: reproduce against a local build or with a safe probe, and record how it was verified. Mark anything not verified as "static review only".
- Rate by real-world criticality for this product: who can exploit it, with what effort, how many customers are affected, what the damage is. Do not inflate theoretical issues.
- Report only; fix nothing during the audit. After the report, ask once whether to fix all approved findings or one at a time, and follow that answer.
- Never print secret values; report only whether they are set or exposed.

## Report

Write to the project's existing audit file, otherwise `docs/security-audit-findings.md`:

```markdown
# Security Audit: Findings and Status
Audit date, scope, method (static review / local run / safe production probes), limits.

## Status overview
| # | Finding | Severity | Verified how | Status |
|---|---|---|---|---|

## Open items
### <#>. <title>
What happens, who is affected, evidence (file:line, request/response), recommended fix, effort.

## Claims vs. behavior
| Claim (source) | Actual behavior | Gap | Recommendation |
|---|---|---|---|

## Accepted by owner / Not checked
```

Severity: CRITICAL (customer data exposed or lost, account takeover, uncontrolled cost), HIGH (exploitable with some effort or limited impact), MEDIUM (needs unlikely conditions), LOW (hardening). End the chat summary with the three most important items and the owner decisions needed.
