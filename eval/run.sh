#!/bin/bash
# Runs one agent on a Harbor dataset (default: Terminal-Bench 2.0 tasks in eval/subset.txt).
#
#   eval/run.sh <job-name> <agent> [more harbor run options]
#   DATASET=terminal-bench-science@0.1 eval/run.sh tbs-jig jig
#   DATASET=terminal-bench-science@0.1 eval/run.sh tbs-terminus2 terminus-2
#
# <agent> is jig (this checkout, through eval/jig_agent.py) or a Harbor agent such as terminus-2
# or mini-swe-agent. The model is deepseek/deepseek-flash unless MODEL says otherwise; CONCURRENCY
# trials run at once (default 1). Set TASKS="a b c" or TASK_FILE=path to pick tasks, or TASKS=all
# for the full dataset. The provider's API key comes from the environment, e.g. DEEPSEEK_API_KEY.
set -euo pipefail
cd "$(dirname "$0")/.."
job=$1 agent=$2
shift 2
[ "$agent" = jig ] && agent=jig_agent:Jig
dataset="${DATASET:-terminal-bench@2.0}"
args=()
if [ "${TASKS:-}" = "all" ]; then
  :
elif [ -n "${TASKS:-}" ]; then
  for task in $TASKS; do args+=(-i "$task"); done
elif [ -n "${TASK_FILE:-}" ]; then
  for task in $(grep -v '^#' "$TASK_FILE"); do args+=(-i "$task"); done
elif [ "$dataset" = "terminal-bench@2.0" ]; then
  for task in $(grep -v '^#' eval/subset.txt); do args+=(-i "$task"); done
fi
PYTHONPATH=eval exec eval/.venv/bin/harbor run -d "$dataset" -a "$agent" -m "${MODEL:-deepseek/deepseek-flash}" \
  "${args[@]}" -n "${CONCURRENCY:-1}" -o eval/jobs --job-name "$job" -y -q "$@"
