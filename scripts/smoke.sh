#!/usr/bin/env bash
# Smoke test of a BUILT CLI: statusline, hook and forecast --json against a throwaway environment.
# Each command must exit 0 with an empty stderr (so no ExperimentalWarning from node:sqlite) and sane stdout.
# CI runs it on exactly the engines floor to prove the `engines.node` claim; it is also safe to run locally.
#
# usage: scripts/smoke.sh [path/to/dist/cli.js]     (default: dist/cli.js in this repo)
# Isolation: HOME and every AGENT_BUDGET_* path point into a temp dir that is removed on exit.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLI="${1:-$ROOT/dist/cli.js}"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/agent-budget-smoke.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
export HOME="$WORK/home"
mkdir -p "$HOME"
unset CLAUDE_CONFIG_DIR XDG_CONFIG_HOME XDG_DATA_HOME
export AGENT_BUDGET_DB="$WORK/ledger.db"
export AGENT_BUDGET_CONFIG="$WORK/config.json"
export AGENT_BUDGET_NOW=1800000000

fail() { echo "smoke: FAIL: $*" >&2; exit 1; }

# run <label> <expected-stdout-substring> <stdin> <args...>: exit 0, empty stderr, stdout contains the substring.
run() {
  local label="$1" want="$2" input="$3"; shift 3
  local out rc=0
  out="$(printf '%s' "$input" | node "$CLI" "$@" 2>"$WORK/stderr")" || rc=$?
  [ "$rc" -eq 0 ] || fail "$label exited $rc: $(cat "$WORK/stderr")"
  [ ! -s "$WORK/stderr" ] || fail "$label wrote to stderr: $(cat "$WORK/stderr")"
  case "$out" in *"$want"*) ;; *) fail "$label stdout lacks '$want': $out" ;; esac
  echo "ok  $label"
}

echo "node $(node -v)"
[ -f "$CLI" ] || fail "$CLI not found"
STATUS='{"session_id":"smoke-1","cwd":"/tmp","model":{"id":"m","display_name":"M"},"cost":{"total_cost_usd":0.5},"rate_limits":{"five_hour":{"used_percentage":10,"resets_at":1800010000}}}'
run "forecast --json (empty ledger)" '"agents":[]' '' forecast --json
run "statusline"                     '5h 10%'      "$STATUS" statusline
run "forecast --json (after data)"   '"claude-code"' '' forecast --json
run "hook"                           'additionalContext' '{"hook_event_name":"UserPromptSubmit","session_id":"smoke-1","prompt":"hi"}' hook
echo "smoke: all passed"
