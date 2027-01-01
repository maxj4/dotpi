---
description: Continue a plan with its next open batch in a fresh session
argument-hint: "<plan-file> [batch]"
---
If $1 is tracked in git, run `git pull --ff-only` first, because another session may have finished a batch. Read the plan at $1. Continue with ${2:-the next open batch}. Read only the files that batch needs; the plan is the source of truth for decisions and status. Stop at the end of the batch as usual.
