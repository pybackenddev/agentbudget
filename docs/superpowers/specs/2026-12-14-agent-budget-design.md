# agent-budget (working title) — budget copilot for AI coding agents

Date: 2026-12-14 · Status: design, pre-implementation

"agent-budget" is a **working title**. The builder should check name availability (npm, GitHub) and may rename.

**Labels used below:** **[Human]** = decided by the human partner. **[Author's call]** = the author's recommendation. The builder may override it, but should say so.

## 1. Intent and why

The human is a software engineer who wants to build an open-source dev tool that makes developers' lives easier. The idea started while browsing trustmrr.com for AI startups.

- **[Human]** The primary goal is **open-source reputation**: stars, adoption, contributors.
- **[Human]** Revenue is a **non-goal for v1**.

### Research path (summary)

- Generic AI categories were rejected: SEO agents, Upwork bots, AI video, social schedulers, outbound. Three independent critiques found platform ToS risk, thin wrappers, and distribution as the real moat. TrustMRR also shows survivors only.
- In dev tools, the proven TrustMRR revenue is in boring "API-in-a-box" products. AI-native dev tools earn under $1k MRR. The pain with the loudest demand is **agent token and limit usage**.
- Generic usage trackers are **saturated**. Examples: ccusage (~20k stars), CodexBar (~24k), CodeBurn (~12k), agentsview (~6.7k), tokscale (~6k), Claude-Code-Usage-Monitor (~8.8k). All of them are racing on "add provider X".
- So differentiation has to come from depth. **[Human]** chose the **budget control** wedge.
- **[Human]** confirmed the pitch is **"forecasting + agent self-awareness, not blocking"**. Blocking already exists:
  - Pacegate: team/server-based, Claude-only hook enforcement with per-developer dollar budgets.
  - opencode-tripwire: per-session cost/step ceiling for OpenCode.
  - opencode-candela: toasts.

## 2. What it is (v1)

A **local-first, single-user tool with no server**:

1. A local **SQLite ledger** of usage and limit snapshots. It is one shared ledger with an `agent` column (`claude-code`, `opencode`) and a `kind` column (plan-window snapshot vs session-cost snapshot). See "Resolved during review".
2. A **Claude Code statusline command**. It reads JSON from stdin and writes a snapshot to the ledger. It can also wrap the user's existing statusline command (chaining), and an `init` command installs it safely. The JSON fields are:
   - `cost.total_cost_usd`, `context_window`, `model`, `session_id`, `transcript_path`
   - `rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` and `resets_at` (epoch seconds)

   `rate_limits` is present only for Pro/Max/Ultra users, and only after the first API response. This path needs **no undocumented OAuth API**.
3. A **forecast** built from snapshot history. It estimates burn rate and time-to-limit for the 5-hour and weekly windows.
4. A **Claude Code hook** on `UserPromptSubmit`, and maybe `PreToolUse`:
   - It injects a remaining-budget line through `hookSpecificOutput.additionalContext` (cap 10k chars).
   - It warns at a threshold.
   - It blocks, using exit 2 or a JSON decision, **only if the user sets an explicit hard cap**. Blocking is OFF by default.
   - It **fails open by default**, so a bug never locks the user out. An `onFailure` setting is available.
5. An **MCP server** exposing `get_remaining_budget` (optional `agent` argument, per-agent results, each labelled with its unit) and `get_forecast`. Any agent can use it to plan around its own limits, including Claude Code and OpenCode.
6. An **OpenCode plugin** (TypeScript). It is built last and is cuttable (see "Resolved during review"):
   - It reads cost and tokens from OpenCode session events or from SQLite (`~/.local/share/opencode/opencode.db`, `OPENCODE_DB` override).
   - It writes session cost/token snapshots into the shared ledger through the CLI contract, not internal imports.
   - It injects the budget line through the session context hook (`event.system`).
   - It throws in `tool.execute.before` only when the user has set an explicit hard cap.
   - OpenCode docs describe a V2 plugin API (`@opencode/plugin`) with a V1 compat entry. The builder must **pin a target version and verify the exact cost field names** (unverified).

**Deferred:**
- OAuth usage poller (undocumented `GET https://api.anthropic.com/api/oauth/usage` with `anthropic-beta: oauth-2025-04-20`; used by CodexBar; ToS unverified)
- transcript parsing (the unverified usage schema and dedup risk live here)
- tokens-per-repo and per-repo budgets
- multi-machine sync
- Codex CLI and Cursor
- team features
- menubar/GUI
- per-PR cost attribution

## 3. Goals, non-goals, anti-goals

**Goals**
- Demonstrable in under 2 weeks.
- One "wow" demo: an agent that sees its remaining budget and adapts or stops before blowing a limit.
- Correct numbers.
- Trivially installable.
- Welcoming to contributors.
- An honest README about limits.

**Non-goals**
- Revenue.
- A generic multi-provider dashboard. Don't race on "add provider X".
- A team server.
- Billing-accurate cost. Cost figures are estimates only.
- Controlling server-side plan limits.

**Anti-goals**
- A hook bug that locks users out of their agent.
- Noticeably slowing every prompt.
- Corrupting or exfiltrating user data. Everything stays local, with no telemetry.
- Pretending to enforce what can't be enforced.

## 4. Hard constraints and known facts

**Verified** (code.claude.com hooks docs, OpenCode docs):
- Claude Code has about 35 hook events.
- `PreToolUse`, `UserPromptSubmit` and `PostToolBatch` can block. `PostToolUse` cannot.
- All hooks receive `session_id`, `transcript_path` and `cwd`.
- Handler types include `command`, `http` and `mcp_tool`.
- The `transcript_path` file is written asynchronously and may lag.
- The statusline is display-only and cannot block.
- OpenCode: a throw in `tool.execute.before` blocks the tool call. The session prompt hook has "no typed rejection API". `ctx.session.interrupt` aborts. An MCP client is supported.

**Unverified. The builder must verify these early, as a spike (section 8):**
- The Claude transcript JSONL `usage` field schema and dedup (message id + requestId). Not needed for v1, because transcript parsing is deferred. Check it only if you want to prepare for later.
- OpenCode's exact cost and token field names.
- OpenCode plugin API version stability.
- Whether the statusline snapshot cadence is dense enough for forecasting.

**Inherent limits. These must be documented in the README:**
- Hooks can't interrupt a turn in flight. Enforcement happens only at prompt and tool boundaries, so overshoot is unavoidable.
- Claude Code cost is a client-side list-price estimate, not the bill.
- Subscription limits are server-side and opaque.
- Users or managed settings can disable hooks.
- Forecasting needs the tool's own history. The API gives only the current % and the reset time.
- Claude Code deletes transcripts after `cleanupPeriodDays` (default 30), so the ledger outlives them.

**Enforceable units in v1** (each cap is configured per unit: percent for plan windows, dollars for cost budgets):
- Plan-window % thresholds from the statusline (Claude subscribers only).
- Session API-dollar-equivalent (any agent).
- Daily dollar total, derived by summing ledger session snapshots.

Tokens per session/day/repo and per-repo budgets are deferred.

## 5. Approaches considered

### Product wedge
| # | Option | Trade-off | Outcome |
|---|---|---|---|
| 1 | Budget control plane | Blocking exists, so differentiate on forecast, MCP and cross-agent (shared ledger + shared MCP tool, not a unified plan limit) | **Chosen [Human]** |
| 2 | Cost-per-PR/task attribution | CodeBurn and agentsview are moving there | Deferred |
| 3 | Correct pricing/parsing library | Useful, but low glamour | Not chosen |
| 4 | Different idea entirely (AI-PR noise filter, agent skills manager) | Restarts research | Not chosen |

### Tech approach
| # | Option | Trade-off | Outcome |
|---|---|---|---|
| A | TypeScript everywhere | One language and toolchain shared with the OpenCode plugin (which still talks to the CLI contract, not internal imports), lowest contributor bar. Node startup is slower. | **Chosen [Human]**, after asking what is better long term |
| B | Rust binary + thin TS OpenCode plugin | Instant startup, but two toolchains, duplicated logic and a higher contributor bar | Not chosen |
| C | TypeScript compiled to a single binary with Bun | Easy distribution, but SQLite handling differs | Later packaging option |

**Long-term rule [Human approved]:** treat the **SQLite schema and the CLI commands** (`statusline`, `hook`, `forecast`, `init`, and a snapshot-write command for the OpenCode plugin) as the **stable contract**. The OpenCode plugin and MCP server talk to that contract, not to internal functions. If hook latency becomes a real problem, replace only the hot-path CLI with a Rust binary. A Bun-compiled binary stays available as a packaging change.

## 6. Architecture sketch

```
        Claude Code                        OpenCode
   statusline │ hook (stdin/out)       plugin (TS) │ MCP client
              ▼                              ▼          ▼
        ┌───────── CLI: statusline | hook | forecast | mcp | init ────────┐
        │   shared TS core: ledger · forecast · budget rules              │
        └───────────────────────── SQLite ledger ─────────────────────────┘
```

- Shared TS core (ledger, forecast, budget rules). On top of it sits the CLI (`statusline`, `hook`, `forecast`, `init`, MCP server entry). The OpenCode plugin talks to the CLI contract, not to the core directly.
- A single npm package, installable via `npx` or `npm i -g`.
- Hot-path commands must be fast. Node startup of about 50–80 ms is acceptable.
- Hot-path commands **must never throw to the host agent**. They catch errors, log them, and fail open.
- **Author's call:**
  - SQLite library.
  - Config file location and format.
  - Budget config schema.
  - Versioned schema migrations from day one.
  - Tests that use recorded fixtures of real statusline and hook payloads.

## 7. Success criteria for v1

- [ ] Install and wire into Claude Code in under 2 minutes with `npx <pkg> init`, not manual JSON editing.
- [ ] The forecast shows time-to-5h-limit and time-to-weekly-limit after a short warm-up of snapshots.
- [ ] In a real session, an agent can call `get_remaining_budget` and also sees the injected budget line. The hook injects and warns by default, blocks only when the user has set an explicit hard cap, and fails open on internal errors.
- [ ] The OpenCode plugin does injection, snapshot writes and (with an explicit cap) abort on the pinned version. If the spike shows the plugin API is unstable, this moves to v1.1 and does not block the release.
- [ ] A README with honest limitations and a demo recording/GIF. A Claude-only demo is acceptable.
- [ ] Unit tests for forecast and budget rules. Fixture-based tests for hook and statusline payloads.

## Resolved during review (Author's calls)

All items below are **[Author's call]**. The human has NOT decided them and can override.

1. **[Author's call] OpenCode vs Claude ledger.**
   - There is one shared SQLite ledger with an `agent` column (`claude-code`, `opencode`) and a `kind` column for snapshot type (plan-window snapshot vs session-cost snapshot).
   - The OpenCode plugin WRITES session cost/token snapshots into the same ledger, via the CLI/contract, not internal imports.
   - Plan-window % (5h/weekly) exists only for Claude Code subscribers.
   - `get_remaining_budget` takes an optional `agent` argument and returns per-agent budgets, each labelled with its unit. There is no fake combined number.
   - For OpenCode, "remaining" means the remainder of the user-configured session/daily dollar budget, not a plan window.
   - The README must say plainly that cross-agent means shared ledger + shared MCP tool, not a unified plan limit.
2. **[Author's call] v1 budget types.**
   - v1 enforces and forecasts ONLY what statusline and OpenCode events give directly: (a) plan-window % for Claude subscribers, (b) session dollar-equivalent cost for any agent, (c) a daily dollar total derived by summing ledger session snapshots.
   - NO transcript parsing in v1. It is deferred, because the unverified usage schema and dedup risk live there.
   - Tokens-per-repo and per-repo budgets are deferred.
   - Each hard cap is configured per unit: percent for plan windows, dollars for cost budgets.
3. **[Author's call] Cut order if the 2-week target slips.** Build order and priority:
   1. Ledger + Claude statusline ingest + forecast.
   2. Claude `UserPromptSubmit` hook with injection/warn.
   3. MCP server.
   4. README + demo (a Claude-only demo is acceptable).
   5. OpenCode plugin LAST and cuttable. If the 1–2 day spike shows the OpenCode plugin API is unstable, ship Claude Code + MCP first and release OpenCode support as v1.1 rather than delay the release.
4. **[Author's call] Target user.**
   - Primary: Claude Code Pro/Max subscribers. They have plan-window data, which is where forecasting is most valuable.
   - API-key users are supported in a degraded mode: no plan windows, so the forecast is dollar-based (burn rate against a user-set session/daily dollar budget).
   - The README and demo target subscribers.
5. **[Author's call] Statusline coexistence.**
   - Claude Code allows one `statusLine` command.
   - `init` edits `settings.json` safely: timestamped backup, idempotent, `--dry-run`, and an `uninstall`.
   - Chaining option: our statusline command wraps and passes stdin through to the user's existing statusline command and prints its output, so people with ccusage or a custom statusline don't lose it.
   - A silent-collector mode (prints nothing) is also available.
   - "Install in under 2 minutes" means `npx <pkg> init`, not manual JSON editing.
6. **[Author's call] Blocking default.**
   - The hook's hard-block is OFF by default.
   - Default behavior is to inject the budget line and warn at a threshold. This matches the "forecasting and self-awareness, not blocking" pitch and the anti-goal of locking users out.
   - Blocking requires the user to set an explicit hard cap.
   - Fail-open stays the default.

## 8. Left to the builder

- Final package name.
- SQLite library.
- Config format.
- Forecasting algorithm. **Author's call:** a simple EWMA burn rate is fine.
- Threshold defaults.
- Exact MCP tool schemas.
- License. **Author's call:** MIT.
- Repo and CI setup.
- README and demo.

**Suggested first step (Author's call):** a 1–2 day spike that resolves the unverified items in section 4. Capture real statusline and hook payloads as fixtures. Read OpenCode's DB and event shapes. Let the results adjust the plan before building.

## 9. Open risks

- **Overlap with Pacegate/tripwire on blocking.** Mitigate by differentiating on forecast, MCP, local-first and cross-agent.
- **OpenCode V1/V2 plugin churn.** Pin a version and isolate it behind the contract.
- **Undocumented or changing vendor surfaces.** Keep the OAuth poller deferred and optional.
- **Vendors shipping native versions** of this feature.
- **Stars may come slowly in a crowded niche.** This is an honest note: the demo and README quality matter more than features.
