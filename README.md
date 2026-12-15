# agentbudget

> Budget awareness for coding agents. A local ledger, a burn-rate forecast, and a one-line "how much is left" that your agent can actually see.

You are on a Claude Code Pro/Max plan. A long session eats your 5-hour window and you only notice when you are cut off. `agentbudget` records the usage numbers Claude Code already exposes, forecasts when you will hit the limit, and injects a short factual line into the agent's context so it can plan around it:

```text
[agentbudget] WARNING: 5h: 82% used, resets in 3h45m, limit in ~18m | session: $0.50 | today: $0.50
```

Everything is local: one SQLite file, no server, no telemetry.

**Try the demo without touching your setup:** `bash scripts/demo.sh` (needs a clone of the repository, because the npm package ships only `dist`, the README and the LICENSE: `git clone https://github.com/pybackenddev/agentbudget.git && cd agentbudget && npm install && npm run build`). It simulates a window climbing from 10% to 82% in a throwaway temp directory and prints the forecast and the hook output. See [docs/demo.md](docs/demo.md).

## Install

Two commands:

```bash
npm i -g @pybackenddev/agentbudget
agentbudget init
```

then use Claude Code as usual. After a few minutes of use, check the forecast with `agentbudget forecast`.

`init` edits your Claude Code `settings.json`. It adds a statusline command (which records a snapshot on every refresh) and a `UserPromptSubmit` hook (which injects the budget line). Requires Node >= 22.13.

Running `npx @pybackenddev/agentbudget init` directly is deliberately refused: the `npx` cache can be evicted, which would break the installed hooks, so `init` prints a message and changes nothing. Install globally as above, or pass `--yes` (`npx @pybackenddev/agentbudget init --yes`) to install from the cache anyway. Hooks installed that way break when the npx cache is evicted, and re-running `init` from a global install repairs them. Other commands, such as `npx @pybackenddev/agentbudget forecast`, work through `npx` without any such restriction.

### Install safety

- **Backup first.** Before changing `settings.json`, `init` writes a timestamped copy next to it: `settings.json.agent-budget-bak-<unix-seconds>` (a `-N` suffix is added if that name is taken).
- **`--dry-run`** prints exactly what would change and writes nothing.
- **Idempotent.** Running `init` again prints `already installed` and changes nothing.
- **Chains your existing statusline.** Claude Code allows one statusline command. If you already have one (for example `ccusage statusline`), `init` saves it and installs `agentbudget statusline --chain`, which records the snapshot and then runs and prints your original. Use `--silent` for a collector that prints nothing, or `--no-statusline` / `--no-hook` to install only one half.
- **Refuses rather than guesses.** If `settings.json` is not valid JSON or not a JSON object, `init` stops and changes nothing.
- **Reversible.** The original statusline is recorded in `install.json`, which sits next to the config file (see `agentbudget config path`) and is keyed by the `settings.json` path, so several Claude config dirs do not interfere.

```bash
agentbudget init --dry-run     # show the plan, change nothing
agentbudget init               # back up, then install
agentbudget init --chain       # force chaining; also --silent, --no-statusline, --no-hook
```

## Uninstall

```bash
agentbudget uninstall --dry-run
agentbudget uninstall
```

`agentbudget uninstall` removes our statusline and hook entries and restores your previous statusline. It writes another timestamped backup first, and leaves any other hooks and settings untouched. The ledger (a SQLite file under `~/.local/share/agent-budget/`, or `$XDG_DATA_HOME`, or `AGENT_BUDGET_DB`) is kept; delete it yourself if you want it gone.

## What you get

| Piece | What it does |
|---|---|
| Statusline command | Reads the JSON Claude Code pipes in and records a snapshot (5-hour %, 7-day %, session cost). Prints a compact line such as `5h 82% · 7d 41% · $0.50`, or nothing with `--silent`. |
| `UserPromptSubmit` hook | Injects the budget line into the agent's context through `additionalContext`, with a `WARNING:` prefix once any budget passes `warnAtPercent`. |
| `forecast` | Burn rate and time-to-limit from your own snapshot history. |
| MCP server | `get_remaining_budget` and `get_forecast`, so any MCP-capable agent can ask. |

Cross-agent here means a **shared ledger + shared MCP tool, not a unified plan limit**. Each agent is reported separately, in its own unit. There is no combined number.

## Forecast

```bash
agentbudget forecast                    # table
agentbudget forecast --agent opencode   # only one agent (claude-code | opencode)
agentbudget forecast --json             # machine-readable
agentbudget forecast --line             # the one-line summary the hook injects
```

Real output (from the demo, with a simulated clock):

```text
AGENT        SCOPE      USED   LIMIT  REMAINING  FORECAST
claude-code  five_hour  82%    100%   18%        limit in ~18m
claude-code  session    $0.50  -      -          no budget set
claude-code  daily      $0.50  -      -          no budget set

claude-code: data as of <1m ago
Percent rows are plan-window usage, $ rows are estimated cost. Agents are reported separately, never summed.
```

The forecast needs history. With fewer than 3 samples over 5 minutes it says `insufficient-data (need 3 samples over 5 min)`, and with no recent snapshots it says `stale`, rather than inventing a number. `--json` and `--line` are the stable, scriptable forms.

`forecast` with an empty ledger prints `No data yet. Run init, then use Claude Code for a few minutes.` If the ledger has data but every plan window has expired and no session is recent, it prints `No active plan windows or sessions (last data <age> ago).` instead.

## Blocking and hard caps

**Blocking is OFF by default.** By default the hook only informs and warns. It blocks a prompt (exit code 2, with the reason on stderr) only when you set an explicit hard cap in the config and the cap is reached. The hook **fails open**: any internal error, bad input or unreadable config allows the prompt, so a bug cannot lock you out. Set `"onFailure": "block"` if you would rather fail closed.

An invalid config also falls back to the defaults (no budgets, no hard caps, so nothing is blocked). `agentbudget config show` then prints the problem to stderr and shows the defaults on stdout.

## Configuration

The config is one optional JSON file. Find it with:

```bash
agentbudget config path    # prints the location (honours AGENT_BUDGET_CONFIG and XDG_CONFIG_HOME)
agentbudget config show    # prints the effective config; a load error goes to stderr
```

Typically `~/.config/agent-budget/config.json`. Create it yourself; every key is optional.

```json
{
  "version": 1,
  "onFailure": "allow",
  "warnAtPercent": 80,
  "budgets": {
    "sessionUsd": 5,
    "dailyUsd": 10
  },
  "hardCaps": {
    "fiveHourPercent": 95,
    "sevenDayPercent": 90,
    "sessionUsd": 8,
    "dailyUsd": 20
  }
}
```

| Key | Meaning |
|---|---|
| `version` | Must be `1`. |
| `onFailure` | `"allow"` (default) or `"block"`: what the hook does if it hits an internal error. |
| `warnAtPercent` | 1-100, default `80`. The injected line gets a `WARNING:` prefix once any budget with a limit reaches this share. |
| `budgets.sessionUsd`, `budgets.dailyUsd` | Soft dollar budgets (estimated cost). They give `forecast` a limit to project against, and never block. |
| `hardCaps.fiveHourPercent`, `hardCaps.sevenDayPercent` | Plan-window percentage (greater than 0, up to 100; Claude subscribers only). The hook blocks at or above this. |
| `hardCaps.sessionUsd`, `hardCaps.dailyUsd` | Dollar caps. The hook blocks at or above this. |

Each cap is in its own unit: percent for plan windows, dollars for cost budgets. Dollar values must be positive numbers. The schema is strict, so a misspelled key (for example `sessionUSD`) is an error and the whole file falls back to the defaults. `agentbudget config show` tells you why.

## MCP server

`get_remaining_budget` (optional `agent` and `session_id` arguments) returns remaining budget **per agent, each labelled with its unit**. `get_forecast` returns burn rate and time-to-limit per agent with a status that explains missing data. Both are read-only.

Each agent entry carries `asOf`, the epoch-second time of the newest snapshot behind its numbers. Compare it with the response's `generatedAt` to judge how stale the figures are. An agent with no data is left out rather than reported as zero.

Add it to your MCP client config:

```json
{
  "mcpServers": {
    "agentbudget": {
      "command": "npx",
      "args": ["-y", "@pybackenddev/agentbudget", "mcp"]
    }
  }
}
```

## Limitations

Please read these before relying on it.

- Hooks **can't interrupt a turn in flight**. Enforcement happens only at prompt and tool boundaries, so overshoot is unavoidable.
- Claude Code cost is a client-side **list-price estimate**, not the bill.
- Subscription limits are **server-side and opaque**. We can only see the current percentage and the reset time that Claude Code reports.
- Users or managed settings can **disable hooks**.
- Forecasting needs the tool's **own history**. The API gives only the current % and the reset time, so a forecast improves only after a few minutes of snapshots.
- Claude Code deletes transcripts after `cleanupPeriodDays` (default 30), so the ledger outlives them.

Also worth knowing:

- API-key users have no plan windows, so they get a degraded, dollar-based forecast: only session and daily cost, and only against the `budgets` you set.
- The statusline runs when Claude Code decides to run it, and can go quiet when the session is idle. The forecast reports `stale` or `insufficient-data` in that case instead of guessing.
- Dollar figures are estimates and are not billing-accurate.

## Status: what is verified

Be skeptical of anything not on this list.

- **Tested here (automated, against the built CLI with synthetic inputs):** the ledger, statusline ingest, forecast maths, config loading, the hook's output and exit codes, `init` / `uninstall` against temporary settings files, the MCP server over stdio, and `scripts/demo.sh`.
- **Has not been verified in a live Claude Code session:** that `additionalContext` actually reaches the model, that exit 2 blocks the prompt as documented, and the real statusline refresh cadence. These follow Claude Code's documentation, and the fixtures are synthetic, built from those docs. A human still needs to run a real session and confirm that the agent sees the injected line and can call `get_remaining_budget`.
- **OpenCode plugin: pending a live check.** It is built and tested against the pinned `@opencode/plugin@2.5.1` types and synthetic events, but it has not been run inside a real OpenCode session. Not yet confirmed live: that cost events arrive, that a `throw` in `execute.before` blocks a tool call, that pushing to `system` reaches the model, and that the summed cost equals what OpenCode itself reports, and that the plugin really spawns `node` from inside OpenCode, which runs on Bun (see [OpenCode](#opencode)). The unticked check is the manual Step 6 in the plan: run a prompt in OpenCode with the plugin installed, then `agentbudget forecast --agent opencode --line` should show `session: $`.
- **Demo GIF:** not recorded yet. The recording is a pending human step; see [docs/demo.md](docs/demo.md).

## OpenCode

The OpenCode plugin is a thin adapter: it records cost into the same ledger and injects the same one-line summary. It talks to the package only through the CLI (`agentbudget snapshot`, `agentbudget forecast --agent opencode --line` / `--json`), with a 2 second timeout per call, and it fails open: if the CLI is missing, slow or broken, OpenCode is not affected.

It targets **`@opencode/plugin@2.5.1`** exactly (an optional peer dependency pinned to that version, not a range). The OpenCode plugin API is still changing, so re-check after OpenCode updates.

Install the package (`npm i -g @pybackenddev/agentbudget`, as above, or add it to the project OpenCode runs in) and add the plugin to your OpenCode config (`opencode.json`):

```json
{
  "plugins": ["@pybackenddev/agentbudget/opencode"]
}
```

The `@pybackenddev/agentbudget/opencode` entry is the package's `exports["./opencode"]` (`dist/plugin.js`); a test checks that OpenCode's own plugin resolver maps it there, but it has not been run inside a real OpenCode session. If your OpenCode version does not resolve a package subpath in `plugins`, give it the absolute path to `dist/plugin.js` of the installed package instead.

What it does:

- **Cost:** on `session.step.ended` and `session.usage.recorded` events it adds up `data.cost` and `data.tokens` per session (each event `id` counted once; `session.usage.updated` is never added) and writes the running per-session total with `agentbudget snapshot --agent opencode`. Writes are coalesced and run one at a time, so streaming does not spawn a process per token.
- **Context line:** the `session` `context` hook appends the budget line to the system prompt.
- **Hard cap (off by default):** the `tool` `execute.before` hook throws, blocking the tool call, only if you set an explicit `hardCaps` entry and OpenCode usage has reached it. Blocking is OFF by default.

See the OpenCode numbers any time with `agentbudget forecast --agent opencode` (add `--line` or `--json`). OpenCode has no 5-hour or 7-day plan windows here, so you get session and daily dollar figures, and only a forecast against `budgets` you set.

**The cost sum is unverified.** That `session.step.ended` plus `session.usage.recorded` add up to OpenCode's true spend (no overlap, no gap) has not been checked against a live priced session, and the dollar unit is likewise unconfirmed (local OpenCode data had only zero costs). After a plugin restart the session's reported total restarts from 0, but agentbudget treats any drop as a restart, so the session and daily totals keep counting up and never go down. Treat OpenCode figures as estimates until that check is done. The live check of the plugin is pending a human (see [Status](#status-what-is-verified)).

Requirements and known limitations of the plugin:

- **Needs `node` >= 22.13 on `PATH`** (or set `AGENT_BUDGET_NODE` to a node binary), because OpenCode itself runs on Bun and the plugin starts the `agentbudget` CLI as a separate Node process. Without node the plugin does nothing (it fails open and retries at most once a minute). That the plugin really spawns node from inside OpenCode is part of the pending live check.
- **Parallel OpenCode sessions are not separated.** `forecast --agent opencode` has no `--session` option, so it reports the newest OpenCode session-cost row from any session. With two sessions running, session A's context line can show session B's cost, and a `hardCaps.sessionUsd` breach in B makes `execute.before` throw for A's tool calls too. A `--session` flag for `forecast` is planned for v1.1.
- **Hard-cap detection can lag up to 15 seconds:** an empty result (no cap set or reached) is cached for 15 s so users without caps do not pay a process spawn per tool call.

OpenCode can also use the MCP tools. Reuse the server from above in the `mcp` section of `opencode.json`:

```json
{
  "mcp": {
    "agentbudget": {
      "type": "local",
      "command": ["npx", "-y", "@pybackenddev/agentbudget", "mcp"]
    }
  }
}
```

## Not in v1

- Transcript parsing
- OAuth usage poller (the undocumented usage endpoint)
- Per-repo budgets, and tokens-per-repo
- Multi-machine sync
- Codex CLI and Cursor
- Team features, GUI / menubar, per-PR cost attribution

## Commands

```text
agentbudget init | uninstall        install / remove the Claude Code integration
agentbudget statusline              Claude Code statusline command (reads JSON on stdin)
agentbudget hook                    Claude Code UserPromptSubmit hook (reads JSON on stdin)
agentbudget forecast                table, --json or --line; optional --agent
agentbudget mcp                     MCP server over stdio
agentbudget snapshot                record a session-cost row (for other agents)
agentbudget config path | show      locate / print the effective config
```

`snapshot --agent <claude-code|opencode> --session <id> --cost <usd> [--input-tokens n] [--output-tokens n] [--model m]` is how a plugin for another agent writes into the shared ledger.

Any error in `statusline`, `hook` or `snapshot` is logged to `errors.log` in the data directory (next to `ledger.db`) and never reaches the host agent.

## Privacy

Everything stays on your machine: a local SQLite file and a local config. There is no network access and no telemetry.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
