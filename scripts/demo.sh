#!/usr/bin/env bash
# agent-budget demo: a 5-hour plan window climbing 10% -> 82% over 75 simulated minutes.
#
# Synthetic statusline JSON only; a simulated clock (AGENT_BUDGET_NOW). SAFE TO RUN DIRECTLY: it makes
# its own temp dir, points HOME and every AGENT_BUDGET_* path into it, and removes it on exit. It never
# reads or writes your real ~/.claude, ledger or config.
#
# Needs a built package (`npm run build`). Override the CLI with AGENT_BUDGET_CLI=/path/to/cli.js.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="${AGENT_BUDGET_CLI:-$ROOT/dist/cli.js}"
[ -f "$CLI" ] || { echo "demo: $CLI not found; run 'npm run build' first" >&2; exit 1; }

WORK="$(mktemp -d "${TMPDIR:-/tmp}/agent-budget-demo.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# Isolation: everything below resolves inside $WORK, whatever the caller's environment was.
export HOME="$WORK/home"
mkdir -p "$HOME"
export TZ=UTC  # "today" is a local calendar day: pin the zone so the demo output is the same everywhere
unset CLAUDE_CONFIG_DIR XDG_CONFIG_HOME XDG_DATA_HOME
export AGENT_BUDGET_DB="$WORK/ledger.db"
export AGENT_BUDGET_CONFIG="$WORK/config.json"

START=1800000000                 # simulated epoch seconds at minute 0
RESETS_AT=$((START + 5 * 3600))  # the 5h window resets 5h after minute 0
SESSION="demo-session-0001"
STEP_MIN=5
MINUTES=75
FROM_PCT=10
TO_PCT=82

cli() { node "$CLI" "$@"; }

statusline_json() { # $1 = used percentage
  printf '{"session_id":"%s","cwd":"/tmp/demo","model":{"id":"demo-model","display_name":"Demo"},"cost":{"total_cost_usd":0.5},"rate_limits":{"five_hour":{"used_percentage":%s,"resets_at":%s}}}' \
    "$SESSION" "$1" "$RESETS_AT"
}

echo "== Simulating $MINUTES minutes of Claude Code use (synthetic statusline input) =="
for ((m = 0; m <= MINUTES; m += STEP_MIN)); do
  pct=$((FROM_PCT + (TO_PCT - FROM_PCT) * m / MINUTES))
  statusline_json "$pct" | AGENT_BUDGET_NOW=$((START + m * 60)) cli statusline --silent
done
echo "recorded $((MINUTES / STEP_MIN + 1)) snapshots, ${FROM_PCT}% -> ${TO_PCT}%"

NOW=$((START + MINUTES * 60))
echo
echo "== agent-budget forecast =="
AGENT_BUDGET_NOW=$NOW cli forecast

echo
echo "== What the agent sees: the UserPromptSubmit hook output =="
printf '{"hook_event_name":"UserPromptSubmit","session_id":"%s","prompt":"keep going"}' "$SESSION" \
  | AGENT_BUDGET_NOW=$NOW cli hook
echo
