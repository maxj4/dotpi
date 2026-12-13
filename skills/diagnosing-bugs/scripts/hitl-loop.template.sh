#!/usr/bin/env bash
# Adapted from mattpocock/skills (skills/engineering/diagnosing-bugs/scripts/hitl-loop.template.sh),
# https://github.com/mattpocock/skills. Copyright (c) 2026 Matt Pocock, MIT License; see THIRD_PARTY_NOTICES.md.
#
# Human-in-the-loop reproduction loop.
# The agent copies this file, edits the steps below, and gives the user a
# single-line command to run it in their own terminal (the agent's bash tool
# has no TTY). Captured answers are printed and written to $OUT, which the
# agent reads afterwards.
#
# Usage:
#   bash hitl-loop.sh            (writes to /tmp/hitl-loop.out)
#   OUT=/tmp/x.out bash hitl-loop.sh
#
# Two helpers:
#   step "<instruction>"          -> show instruction, wait for Enter
#   capture VAR "<question>"      -> show question, read response into VAR
#
# Captured values end up in $OUT as plain text, so capture observations only.
# Never ask for passwords, tokens or other secrets; leave signing in to the
# user as a `step`.

set -euo pipefail

OUT="${OUT:-/tmp/hitl-loop.out}"
CAPTURED=()

step() {
  printf '\n>>> %s\n' "$1"
  read -r -p "    [Enter when done] " _
}

capture() {
  local var="$1" question="$2" answer
  printf '\n>>> %s\n' "$question"
  read -r -p "    > " answer
  printf -v "$var" '%s' "$answer"
  CAPTURED+=("$var")
}

# --- edit below ---------------------------------------------------------

step "Open the app at http://localhost:3000 and sign in."

capture ERRORED "Click the 'Export' button. Did it throw an error? (y/n)"

capture ERROR_MSG "Paste the error message (or 'none'):"

# --- edit above ---------------------------------------------------------

: >"$OUT"
printf '\n--- Captured ---\n'
for var in "${CAPTURED[@]}"; do
  printf '%s=%s\n' "$var" "${!var}" | tee -a "$OUT"
done
printf '\nSaved to %s - tell the agent it is done.\n' "$OUT"
