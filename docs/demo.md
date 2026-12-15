# Demo

> **Status: the demo GIF has not been recorded yet.** Recording it is a pending human step. This file is the script to follow. Do not publish a mock-up in its place.

## What the demo shows

An agent that sees its remaining budget before it blows a limit. A 5-hour plan window climbs from 10% to 82% over 75 simulated minutes, `forecast` predicts the limit, and the `UserPromptSubmit` hook injects a warning line into the agent's context.

## Run the scripted version

The npm package ships only `dist`, the README and the LICENSE, so the script needs a clone of the repository:

```bash
git clone https://github.com/pybackenddev/agentbudget.git
cd agentbudget
npm install
npm run build
bash scripts/demo.sh
```

The script is safe to run directly. It:

- creates its own `mktemp` directory and removes it on exit;
- sets `HOME` and `AGENT_BUDGET_DB` / `AGENT_BUDGET_CONFIG` inside that directory itself, and unsets `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME` and `XDG_DATA_HOME`, so it never reads or writes your real `~/.claude`, ledger or config;
- pins `TZ=UTC`, so the "daily" line is the same in every time zone;
- feeds `agentbudget statusline --silent` synthetic JSON (no real session, no real numbers) with a simulated clock (`AGENT_BUDGET_NOW`), then prints `forecast` and the `hook` output.

Expected output (abridged):

```text
== agentbudget forecast ==
AGENT        SCOPE      USED   LIMIT  REMAINING  FORECAST
claude-code  five_hour  82%    100%   18%        limit in ~18m
...
== What the agent sees: the UserPromptSubmit hook output ==
{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"[agentbudget] WARNING: 5h: 82% used, resets in 3h45m, limit in ~18m | ..."}}
```

## Record the GIF (manual, pending)

Use a throwaway Claude config dir so your real settings are untouched:

1. `export CLAUDE_CONFIG_DIR=$(mktemp -d)` and `export AGENT_BUDGET_DB=$(mktemp -d)/ledger.db` in the recording shell.
2. Install globally (`npm i -g @pybackenddev/agentbudget`), then `agentbudget init --dry-run`, then `agentbudget init`.
3. Start a recording (asciinema or a screen recorder). Show, in order:
   - `agentbudget init --dry-run` and `agentbudget init` (note the backup line);
   - `bash scripts/demo.sh`, for the 10% to 82% climb with a deterministic forecast;
   - in a real Claude Code session on a subscription plan, the agent answering a question about its budget, ideally by calling `get_remaining_budget` through the MCP server (see the README for the snippet);
   - `agentbudget uninstall`.
4. Convert to a GIF (for example with `agg`), keep it under ~10 s per scene, and put it at the top of the README.

## Pending human verification (not done)

These are documented behaviours that have **not** been checked against a live session. Record the result alongside the GIF:

- The agent actually sees the injected `[agentbudget]` line (`additionalContext` reaching the model).
- With an explicit `hardCaps` entry reached, exit 2 blocks the prompt and the message is shown.
- The real statusline refresh cadence while active and while idle (`scripts/spike/capture.sh` measures it).
- The agent can call `get_remaining_budget` and reads the per-agent, unit-labelled answer correctly.
