#!/usr/bin/env bash
# Run a benchmark job and print the comparison. Extra arguments go to `harbor run`.
#   bench/harbor/run.sh [config.yaml] [harbor options...]
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."
command -v harbor >/dev/null || { echo "Harbor is missing: uv tool install harbor==0.31.0" >&2; exit 1; }
config=bench/harbor/pilot.yaml
if [[ ${1:-} == *.yaml ]]; then config=$1; shift; fi
# Harbor sends usage statistics by default; tasks can be based on private code.
export HARBOR_TELEMETRY=0
export PYTHONPATH="$PWD/bench/harbor${PYTHONPATH:+:$PYTHONPATH}"
job="$(basename "$config" .yaml)-$(date +%Y%m%d-%H%M%S)"
harbor run -c "$config" --job-name "$job" -y "$@"
node --experimental-strip-types --no-warnings bench/report.ts "bench/jobs/$job"
