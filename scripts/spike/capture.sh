#!/usr/bin/env bash
# capture.sh - Task 0 spike capture helper for agent-budget (HUMAN-RUN, not run by automation).
#
# Purpose: measure how often Claude Code invokes the statusLine command (active vs idle)
# and capture real, redacted statusline/hook payloads to replace the synthetic fixtures.
#
# Modes:
#   capture.sh        statusLine mode: append "<epoch.nanos>\t<stdin as one line>" to
#                     $SPIKE_DIR/statusline.log and print "spike" to stdout.
#   capture.sh hook   hook mode: append the same record to $SPIKE_DIR/hook.log,
#                     print nothing, exit 0 (never blocks or alters the prompt).
#
# Environment:
#   SPIKE_DIR   output directory (default: /tmp/agent-budget-spike). Created if missing.
#
# HOW TO RUN (human, with a SCRATCH Claude config dir - never your real ~/.claude):
#   1. export CLAUDE_CONFIG_DIR=$(mktemp -d)/claude-scratch ; mkdir -p "$CLAUDE_CONFIG_DIR"
#   2. export SPIKE_DIR=/tmp/agent-budget-spike
#   3. Write $CLAUDE_CONFIG_DIR/settings.json (absolute path to this script):
#        {
#          "statusLine": {"type": "command", "command": "/abs/path/scripts/spike/capture.sh"},
#          "hooks": {"UserPromptSubmit": [{"hooks": [
#            {"type": "command", "command": "/abs/path/scripts/spike/capture.sh hook", "timeout": 5}
#          ]}]}
#        }
#   4. Run `claude` with that CLAUDE_CONFIG_DIR and log in to the scratch dir.
#   5. Work actively for ~10 minutes (send prompts), then sit idle for ~10 minutes.
#   6. Measure: awk -F'\t' '{print int($1/60)}' $SPIKE_DIR/statusline.log | sort | uniq -c
#      (invocations per minute; compare active vs idle). Also check rate_limits appear only
#      after the first response, and whether each window can be absent independently.
#   7. Redact (session_id, paths, ids) and replace tests/fixtures/*.json with real payloads;
#      update docs/spike/2026-12-14-findings.md (## Statusline cadence, payload shape, hook).
#
# The log holds raw payloads (paths, session ids): keep it out of git until redacted.
set -u

SPIKE_DIR="${SPIKE_DIR:-/tmp/agent-budget-spike}"
mkdir -p "$SPIKE_DIR"
mode="${1:-statusline}"

# Collapse stdin to one line so each record is exactly one log line.
payload="$(tr '\n' ' ')"
ts="$(date +%s.%N)"

case "$mode" in
  hook)
    printf '%s\t%s\n' "$ts" "$payload" >> "$SPIKE_DIR/hook.log"
    exit 0
    ;;
  *)
    printf '%s\t%s\n' "$ts" "$payload" >> "$SPIKE_DIR/statusline.log"
    echo "spike"
    ;;
esac
