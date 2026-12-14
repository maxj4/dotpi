#!/usr/bin/env bash
# Install the example config from dotfiles/ into ~/.pi/agent. Non-destructive:
#   - missing target  -> copied
#   - identical       -> skipped
#   - different       -> skipped (merge by hand), unless --force: backup to <file>.bak-<timestamp>, then overwritten
#   - extensions/subagent/config.json also holds local pi-subagents state, so it is merged
#     instead (jq deep merge, repo keys win, other keys kept); same backup, needs jq
# The *.example.json files (verify-gate, handoff) are only installed with --with-examples;
# otherwise they stay examples to copy by hand (see docs/configuration.md).
# Usage: scripts/install-dotfiles.sh [--force] [--dry-run] [--with-examples]
set -euo pipefail
FORCE=0; DRY=0; EXAMPLES=0
usage() {
  cat <<'EOF'
Usage: scripts/install-dotfiles.sh [--force] [--dry-run] [--with-examples]
Copies dotfiles/ into the pi agent dir ($PI_CODING_AGENT_DIR, else ~/.pi/agent).
  --force          overwrite files that differ (backup to <file>.bak-<timestamp> first);
                   extensions/subagent/config.json is merged (repo keys win, others kept)
  --dry-run        only print what would happen
  --with-examples  also install verify-gate.json and handoff.json from the *.example.json files
  -h, --help       show this help
EOF
}
for a in "$@"; do case "$a" in --force) FORCE=1;; --dry-run) DRY=1;; --with-examples) EXAMPLES=1;; -h|--help) usage; exit 0;; *) echo "unknown option: $a" >&2; usage >&2; exit 2;; esac; done
SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/dotfiles"
# pi agent dir: PI_CODING_AGENT_DIR (pi's own variable), PI_AGENT_DIR (older alias), else ~/.pi/agent
DST="${PI_CODING_AGENT_DIR:-${PI_AGENT_DIR:-$HOME/.pi/agent}}"
DST="${DST/#\~/$HOME}"
TS="$(date +%Y%m%d-%H%M%S)"
run() { if [ "$DRY" = 1 ]; then echo "  (dry-run) $*"; else "$@"; fi; }
# status labels: "would ..." in dry-run, past tense otherwise
if [ "$DRY" = 1 ]; then CREATED="would create "; REPLACED="would replace"; MERGED="would merge  "; else CREATED="created      "; REPLACED="replaced     "; MERGED="merged       "; fi
[ "$DRY" = 1 ] || mkdir -p "$DST"

# source file -> target path relative to $DST (example files lose the .example suffix;
# subagent-config.json goes where pi-subagents reads it)
target_of() {
  case "$1" in
    subagent-config.json) echo "extensions/subagent/config.json";;
    *) echo "${1/.example/}";;
  esac
}
# merged files: repo keys are deep-merged into the existing JSON instead of replacing it
merge_one() {
  local src="$1" dst="$2" name="$3" merged
  if ! command -v jq >/dev/null; then
    echo "skipped       $name (exists; merging needs jq)"; return 0
  fi
  merged="$(mktemp)"
  jq -s '.[0] * .[1]' "$dst" "$src" > "$merged"
  if jq . "$dst" | cmp -s - "$merged"; then
    echo "unchanged     $name"
  elif [ "$FORCE" = 1 ]; then
    run cp "$dst" "$dst.bak-$TS"; run cp "$merged" "$dst"; echo "$MERGED $name (repo keys; backup: $name.bak-$TS)"
  else
    echo "skipped       $name (repo keys differ; --force merges them, other keys are kept)"
  fi
  rm -f "$merged"
}
install_one() {
  local name; name="$(target_of "$1")"
  local src="$SRC/$1" dst="$DST/$name"
  [ -f "$src" ] || return 0
  if [ -e "$dst" ] && [ "$1" = subagent-config.json ]; then
    merge_one "$src" "$dst" "$name"
  elif [ ! -e "$dst" ]; then
    if [ "$DRY" = 0 ]; then mkdir -p "$(dirname "$dst")"; fi
    run cp "$src" "$dst"; echo "$CREATED $name"
  elif cmp -s "$src" "$dst"; then
    echo "unchanged     $name"
  elif [ "$FORCE" = 1 ]; then
    run cp "$dst" "$dst.bak-$TS"; run cp "$src" "$dst"; echo "$REPLACED $name (backup: $name.bak-$TS)"
  else
    echo "skipped       $name (exists and differs; compare: diff \"$dst\" \"$src\")"
  fi
}

FILES=(settings.json mcp.json hermes-memory-config.json subagent-config.json APPEND_SYSTEM.md)
[ "$EXAMPLES" = 1 ] && FILES+=(verify-gate.example.json handoff.example.json)
for f in "${FILES[@]}"; do
  install_one "$f"
done
[ "$EXAMPLES" = 1 ] || echo "Examples not installed (verify-gate, handoff); add --with-examples or copy them by hand."
if [ "$DRY" = 1 ]; then echo "Dry run: nothing was changed."; else echo "Done. Nothing was deleted."; fi
echo "Add this package with: pi install npm:@maxj4/dotpi"
