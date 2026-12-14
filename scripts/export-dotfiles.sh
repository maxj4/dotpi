#!/usr/bin/env bash
# Export live pi agent config -> dotfiles/ (sanitized). Shows a diff; does not commit.
# APPEND_SYSTEM.md is hand-maintained (generic version) and is never exported.
# Best-effort: the checks below catch common secrets and personal paths, not everything.
# Always review the diff before committing.
set -euo pipefail
command -v jq >/dev/null || { echo "jq is required" >&2; exit 1; }
# pi agent dir: PI_CODING_AGENT_DIR (pi's own variable), PI_AGENT_DIR (older alias), else ~/.pi/agent
SRC="${PI_CODING_AGENT_DIR:-${PI_AGENT_DIR:-$HOME/.pi/agent}}"
SRC="${SRC/#\~/$HOME}"
DST="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/dotfiles"
mkdir -p "$DST"

FILES=(settings.json mcp.json hermes-memory-config.json subagent-config.json)
# temp files are written next to the targets and only moved into place after the check passes
cleanup() { for f in "${FILES[@]}"; do rm -f "$DST/$f.new"; done; }
trap cleanup EXIT

# replace the home directory with ~ (literal match, safe for any characters in $HOME)
unhome() { HOME_DIR="$HOME" perl -pe 's/\Q$ENV{HOME_DIR}\E/~/g'; }

# local paths: absolute, ~, ./ or ../ (e.g. the dogfooded checkout of this repo)
LOCAL='^(/|~|\./|\.\./)'

if [ -f "$SRC/settings.json" ]; then
  jq --arg local "$LOCAL" '
    del(.lastChangelogVersion, .extensionChangelogVersions)
    | if .packages then .packages |= map(select(
        (if type == "string" then . else (.source // "") end) | test($local) | not
      )) else . end' "$SRC/settings.json" | unhome > "$DST/settings.json.new"
fi

# pi-subagents config: only the shared keys (the file also holds local UI state such as
# companionSuggestions with workspace paths). Keys missing from the live file are dropped;
# if none of them is set, nothing is exported (an empty {} would clobber the repo copy).
SUBAGENT_CFG="$SRC/extensions/subagent/config.json"
if [ -f "$SUBAGENT_CFG" ]; then
  jq '{forkContext, maxSubagentSpawnsPerSession} | with_entries(select(.value != null))' \
    "$SUBAGENT_CFG" | unhome > "$DST/subagent-config.json.new"
  if [ "$(jq -c . "$DST/subagent-config.json.new")" = "{}" ]; then
    rm -f "$DST/subagent-config.json.new"
    echo "export: $SUBAGENT_CFG has no shared keys, skipped" >&2
  fi
fi

# plain copies (re-formatted by jq so diffs stay stable)
for f in mcp.json hermes-memory-config.json; do
  if [ -f "$SRC/$f" ]; then jq . "$SRC/$f" | unhome > "$DST/$f.new"; fi
done

NEW=()
for f in "${FILES[@]}"; do if [ -f "$DST/$f.new" ]; then NEW+=("$DST/$f.new"); fi; done
[ "${#NEW[@]}" -gt 0 ] || { echo "export: nothing to export from $SRC" >&2; exit 1; }

# safety net, run on the temp files before anything in dotfiles/ is replaced:
#  - secret-looking values (API keys, GitHub/AWS/Slack tokens, bearer tokens)
#  - secret-looking keys with a literal value (a "${VAR}" reference is fine)
#  - personal paths left over after the ~ rewrite
SECRET_VALUES='sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[abposr]-[A-Za-z0-9-]{10,}|[Bb]earer\s+[A-Za-z0-9._~+/-]{10,}'
SECRET_KEYS='"[^"]*(api[_-]?key|token|secret|password|passwd|authorization|credential)"\s*:\s*"(?!\$\{[A-Za-z_][A-Za-z0-9_]*\}")[^"]+'
PATHS='"~"|~/|/home/[^/"]+|/Users/[^/"]+'
if grep -nPi "$SECRET_KEYS" "${NEW[@]}" || grep -nP "$SECRET_VALUES|$PATHS" "${NEW[@]}"; then
  echo "export: suspicious content found above - nothing in dotfiles/ was changed." >&2
  echo "Remove it from the live config (or adjust this script), then export again." >&2
  exit 1
fi

for f in "${NEW[@]}"; do mv "$f" "${f%.new}"; done

echo "Exported to $DST. Changes:"
git -C "$DST" status --short -- . 2>/dev/null || true
git -C "$DST" --no-pager diff -- . 2>/dev/null || true
echo "Review the diff before committing (the checks are best-effort)."
