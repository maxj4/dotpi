---
description: Continue a plan with its next open batch in a fresh session
argument-hint: "<plan-file> [batch]"
---
Read the plan at $1. Continue with ${2:-the next open batch}. Read only the files that batch needs; the plan is the source of truth for decisions and status. Stop at the end of the batch as usual.
