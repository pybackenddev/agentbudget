# agent-budget v1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship a local-first budget copilot for AI coding agents: a shared SQLite ledger fed by the Claude Code statusline, an EWMA forecast of time-to-limit, a fail-open `UserPromptSubmit` hook, a safe `init`, an MCP server, and (cuttable) an OpenCode plugin.

**Architecture:** One TypeScript npm package. A pure core (`ledger`, `forecast`, `budget`, `config`) sits under thin CLI commands (`statusline`, `snapshot`, `hook`, `forecast`, `init`, `uninstall`, `mcp`) that are lazily imported so hot-path commands load almost nothing. The SQLite schema and the CLI commands are the stable contract. The OpenCode plugin uses only the CLI. The MCP server is an entry point in the same package (spec §6) that shares the core (`buildReport`, `forecastView`); the schema is its contract.

**Tech Stack:** Node >=22.13, TypeScript, `node:sqlite`, `node:util` `parseArgs`, vitest, tsup, `@modelcontextprotocol/sdk`, zod.

**Spec:** `docs/superpowers/specs/2026-12-14-agent-budget-design.md` (read it, including "Resolved during review"; this plan argues from it).

## Tooling decisions (the plan's calls; the spec leaves them to the builder)

- **SQLite: `node:sqlite` (built in), floor Node >=22.13.** Zero native build means `npx <pkg> init` cannot die in node-gyp, which protects the "under 2 minutes" criterion. It costs the Node 20 floor, but Node 20 reached EOL in April 2026. It is behind `src/core/sqlite.ts` plus the `Ledger` interface, so swapping to better-sqlite3 is one file. Task 0 verifies the experimental-warning behaviour; the floor lives in one constant (`NODE_FLOOR` in `src/meta.ts`, checked against `package.json` by Task 9).
- **Arg parsing: `node:util` `parseArgs` + a lazy dynamic-import dispatcher**, not commander. The hot path must not load the MCP SDK, zod schemas for other commands, or a CLI framework.
- **Build: tsup** (ESM, `splitting: true`, `dist/cli.js`). **Tests: vitest.** **Config: JSON validated by zod.** **License: MIT.**
- **Package name:** `agent-budget` is a working title and the npm name is already held by a `0.0.1 "Reserved"` placeholder. All code uses `agent-budget` as the working name via the single constant `PKG_NAME` in `src/meta.ts`. Task 9 does the final availability check and rename (the human owns the final name).

## Global Constraints

Copied from the spec. Every task implicitly includes these.

- **[Human]** Primary goal is open-source reputation. Revenue is a non-goal for v1.
- "A **local-first, single-user tool with no server**".
- "A single npm package, installable via `npx` or `npm i -g`." TypeScript everywhere ("TypeScript everywhere" was chosen [Human]).
- "Treat the **SQLite schema and the CLI commands** (`statusline`, `hook`, `forecast`, `init`, and a snapshot-write command for the OpenCode plugin) as the **stable contract**. The OpenCode plugin and MCP server talk to that contract, not to internal functions." (Plan reading, spec §6: the OpenCode plugin uses only the CLI; the MCP server is a CLI entry sharing the core in the same package, with the schema as its contract.)
- Shared ledger: one SQLite ledger with an `agent` column (`claude-code`, `opencode`) and a `kind` column (plan-window snapshot vs session-cost snapshot). "Versioned schema migrations from day one."
- "Hot-path commands must be fast. Node startup of about 50–80 ms is acceptable."
- "Hot-path commands **must never throw to the host agent**. They catch errors, log them, and fail open."
- "It **fails open by default**, so a bug never locks the user out. An `onFailure` setting is available."
- "Blocking is OFF by default." The hook blocks (exit 2) "**only if the user sets an explicit hard cap**". Default behaviour is inject the budget line and warn at a threshold.
- Injection through `hookSpecificOutput.additionalContext` (cap 10k chars).
- "Everything stays local, with no telemetry." Never corrupt or exfiltrate user data.
- No transcript parsing, no OAuth poller, no per-repo budgets, no tokens-per-repo budgets in v1 (deferred).
- Enforceable units: plan-window % (Claude subscribers only), session API-dollar-equivalent (any agent), daily dollar total (sum of ledger session snapshots). "Each cap is configured per unit: percent for plan windows, dollars for cost budgets."
- `get_remaining_budget` takes an optional `agent` argument and returns per-agent budgets, each labelled with its unit. "There is no fake combined number."
- Cost figures are estimates only ("Billing-accurate cost" is a non-goal). The README must say cross-agent means "shared ledger + shared MCP tool, not a unified plan limit", and must document every "Inherent limit" in spec section 4.
- Statusline: Claude Code allows one `statusLine` command. `init` does a timestamped backup, is idempotent, supports `--dry-run`, and has an `uninstall`. Chaining wraps and passes stdin to the user's existing statusline command and prints its output. A silent-collector mode prints nothing.
- Target user: Claude Code Pro/Max subscribers. API-key users get a degraded dollar-based forecast.
- Cut order: ledger+statusline+forecast, then hook, then MCP, then README+demo, then OpenCode plugin LAST and cuttable (to v1.1).
- License: MIT (author's suggestion). Fixture-based tests for hook and statusline payloads.

## Review Focus

The inputs the spec implies but never names. Each has a pinned test in the owning task (task in brackets).

1. **Malformed, empty, partial or rate-limit-less statusline JSON** (empty stdin, truncated JSON, `rate_limits` missing for API-key users or before the first response, only `five_hour` present, non-numeric `used_percentage`, `cost` without `session_id`). Expected: no throw, exit 0, no garbage rows, and the user's statusline is still shown. [Task 1; the API-key path again in Tasks 2 and 3]
2. **`settings.json` missing, invalid JSON, already modified, or already has someone else's `statusLine` or `hooks`.** Expected: missing creates the file. Invalid refuses and leaves the file byte-identical. Already installed means no change and no new backup. Foreign entries are preserved, never clobbered. [Task 4]
3. **The chained user statusline command fails, hangs, exits non-zero, or prints a huge or empty output.** Expected: the snapshot is already written, the wrapper returns within its timeout with exit 0, and Claude's status line is never broken by us. [Task 4]
4. **Forecast time anomalies:** `resets_at` in the past, `resets_at` implausibly far ahead (clock skew), snapshots dated in the future, fewer than 3 snapshots, snapshots from before a window rolled over, zero burn. Expected: `insufficient-data` / `expired` / `clock-skew`, never `NaN`, `Infinity` or negative seconds. [Task 2]
5. **Concurrent writers:** several Claude sessions' statusline calls, plus hook reads and `snapshot` writes, hitting one SQLite file, including first-run migration races. Expected: no `SQLITE_BUSY` surfaced, no lost rows, `user_version` ends at the latest version. [Task 1]

---

## File Structure

```
package.json  tsconfig.json  tsup.config.ts  vitest.config.ts  LICENSE  README.md
src/meta.ts                  PKG_NAME, NODE_FLOOR, OUR_COMMAND_RE used to recognise our own settings entries
src/cli.ts                   main(argv, io): lazy-import dispatcher; bin entry
src/io.ts                    Io + CommandFn types; real Io (stdin reader with size cap)
src/commands/statusline.ts   read stdin -> parse -> ingest -> print (compact | silent | chained)
src/commands/snapshot.ts     snapshot-write command (contract for OpenCode plugin)
src/commands/hook.ts         thin wrapper over core/hook.ts
src/commands/forecast.ts     --json | --line | human table
src/commands/init.ts         init flags -> core/settings.ts; exports runInit and runUninstall
src/commands/uninstall.ts    3-line re-export of runUninstall (cli.ts dispatches by file name)
src/commands/config.ts       `config path|show`
src/commands/mcp.ts          starts stdio MCP server
src/core/types.ts            Agent, Kind, NewSnapshot, Snapshot, Point
src/core/sqlite.ts           loads node:sqlite via createRequire, suppresses the experimental warning
src/core/migrations.ts       MIGRATIONS: string[] + migrate(db)
src/core/ledger.ts           Ledger interface, openLedger, defaultDbPath, startOfLocalDay
src/core/clock.ts            nowSec(env) honouring AGENT_BUDGET_NOW (tests/demo only)
src/core/log.ts              logError(), runGuarded(): never throw; size-capped errors.log in the DATA dir
src/core/statusline.ts       parseStatusline (tolerant), ingestStatusline, compactLine
src/core/forecast.ts         ewmaBurn, forecastWindow, forecastDollars (pure)
src/core/config.ts           Config schema, DEFAULT_CONFIG, loadConfig, configPath
src/core/budget.ts           buildReport, findHardCapBreach (pure over Ledger+Config)
src/core/format.ts           formatDuration, formatBudgetLine, formatForecastTable
src/core/views.ts            ForecastView + forecastView (pure; the stable `forecast --json` schema)
src/core/hook.ts             runHook: payload -> HookResult
src/core/settings.ts         planInstall/planUninstall on parsed settings (pure) + file IO with backup
src/core/chain.ts            runChained(): spawn user's statusline with timeout
src/mcp/server.ts            createMcpServer(deps); src/mcp/views.ts remainingView (+ re-exports forecastView from core/views.ts)
src/opencode/bridge.ts       API-independent plugin logic over the CLI contract (Task 8)
src/opencode/plugin.ts       thin adapter to the pinned plugin API (Task 8)
tests/helpers.ts             tmpDb(), loadFixture(), runCli(), fakeIo()
tests/global-setup.ts        builds dist once for e2e tests
tests/fixtures/*             SYNTHETIC-from-docs payloads (Task 0; a human may later replace them with real captures); fixtures/README.md labels which is which
docs/spike/2026-12-14-findings.md   Task 0 deliverable
scripts/spike/capture.sh     Task 0 capture tee-script for a HUMAN to run later (not product code; the executor never runs it live)
scripts/demo.sh              Task 7
.github/workflows/ci.yml, release.yml    Task 9
```

---

### Task 0: SPIKE (1–2 days) — verify what is verifiable, write synthetic-from-docs fixtures

**Safety rules (non-negotiable for the executor).** Task 0 never modifies the real `~/.claude/settings.json`, never reads `~/.claude/.credentials.json`, and never runs a live Claude Code session on the user's account or quota. The Claude fixtures are SYNTHETIC, built from the documented schemas. `capture.sh` is written and documented for a human to run later against a scratch `CLAUDE_CONFIG_DIR`; the executor does not run it. The OpenCode DB (`~/.local/share/opencode/opencode.db`) holds real sessions: open it read-only, read table/column names only, never print or commit row content.

**Files:**
- Create: `scripts/spike/capture.sh`, `docs/spike/2026-12-14-findings.md`
- Create: `tests/fixtures/statusline-full.json`, `statusline-no-rate-limits.json`, `statusline-five-hour-only.json`, `hook-userpromptsubmit.json`, `README.md` (the fixtures README), and (if GO) `opencode-events.json`
- Test: none (the deliverable is the findings file and fixtures; no product code)

**Interfaces:**
- Consumes: nothing.
- Produces: the findings file with these exact `##` section headings, which later tasks cite: `## Statusline cadence`, `## Statusline payload shape`, `## Hook payload shape`, `## node:sqlite`, `## OpenCode plugin API`, `## OpenCode cost fields`, `## Decision: Task 8 GO/NO-GO`. The fixtures (4 JSON + README, plus `opencode-events.json` on GO). The Node floor (one value, consumed by Task 1 `NODE_FLOOR`/`engines` and Task 9). `MIN_SAMPLES`/`MIN_SPAN_SEC`/`MAX_GAP_SEC` stay at the Task 2 defaults (3 / 300 / 1800): cadence is UNVERIFIED, so there is nothing to retune.

- [ ] **Step 1: Write `scripts/spike/capture.sh`** (documented in a header comment, not run by the executor). It appends `$(date +%s.%N)\t<stdin as one line>` to `$SPIKE_DIR/statusline.log` and echoes `spike` to stdout. A second mode, `capture.sh hook`, appends the same to `hook.log` and exits 0 with no stdout. The header comment tells a human: use a scratch `CLAUDE_CONFIG_DIR` they log into, point that dir's `settings.json` `statusLine`/`hooks` at the script, run 10 active + 10 idle minutes, then replace the synthetic fixtures with redacted real ones and update the findings.
- [ ] **Step 2: Statusline fixtures (synthetic).** Build from the documented statusline JSON (code.claude.com statusline docs; fetch them): `session_id`, `transcript_path`, `cwd`, `model` (record the documented type: object `{id, display_name}`), `cost.total_cost_usd`, `context_window`, and `rate_limits.five_hour` / `rate_limits.seven_day` each `{used_percentage, resets_at}` with `resets_at` in epoch seconds. Write `statusline-full.json` (both windows), `statusline-five-hour-only.json` (no `seven_day`), `statusline-no-rate-limits.json` (no `rate_limits`, the API-key / before-first-response case). Use fake values and a fake `transcript_path`/`cwd`. Record the documented types under `## Statusline payload shape`.
- [ ] **Step 3: Statusline cadence = UNVERIFIED.** Under `## Statusline cadence` write: "UNVERIFIED — no live session was run; defaults kept (MIN_SAMPLES 3, MIN_SPAN_SEC 300, MAX_GAP_SEC 1800). A human should run `scripts/spike/capture.sh` to measure invocations per minute active vs idle." Add the design note: the forecast must not depend on dense snapshots; with sparse snapshots it must degrade to `insufficient-data`/`stale`, never to a wrong number (Task 2 pins a sparse-series test).
- [ ] **Step 4: Hook payload and registration (synthetic from docs).** From the hooks docs (code.claude.com), write `hook-userpromptsubmit.json` with `session_id`, `transcript_path`, `cwd`, `hook_event_name: "UserPromptSubmit"`, `prompt`. Under `## Hook payload shape` record: (a) that those keys, including `hook_event_name` and `session_id`, are documented; (b) the `settings.json` registration shape `{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"...","timeout":5}]}]}}` as documented, plus the documented output contract (`hookSpecificOutput.additionalContext`, exit 2 blocks). Mark that "additionalContext reaches the model" and "exit 2 blocks the prompt" are DOCUMENTED, NOT live-verified (pending human, see Task 4 smoke).
- [ ] **Step 5: `fixtures/README.md`.** One row per fixture, each labelled `synthetic - from docs` (and `derived` for the two Claude variants made by deleting keys), with the source URL and the date. State: "Replace with real redacted captures once a human has run `capture.sh`; tests must keep passing against either." `opencode-events.json` is labelled by how it was produced (Step 7).
- [ ] **Step 6: `node:sqlite`** (automatable). Run `node -v` (expect 22.23.2 here) and `npx -y node@22.13.0 -v`; on each run a script that does `createRequire(import.meta.url)('node:sqlite')` with an `emitWarning` filter, opens a temp DB, sets `PRAGMA busy_timeout=5000` then `PRAGMA journal_mode=WAL`, inserts and reads a row, and prints whether an `ExperimentalWarning` reached stderr with and without the filter. Record the cold start of `node -e 0` vs open-DB. Write results under `## node:sqlite`, then the single line `Node floor: >=22.13` (change it only if 22.13.0 fails, and then Task 1's `NODE_FLOOR`, `package.json` and Task 9's test follow this one value).
- [ ] **Step 7: OpenCode** (automatable, read-only). Installed `opencode --version` (v2.0.29 on this machine). (a) Run `npm view @opencode/plugin versions dist-tags` and the same for `@opencode-ai/plugin`; choose the package matching the installed major (2.x → `@opencode/plugin`, expected 2.5.1) and pin the exact version. Install it into a scratch dir under `/tmp/opencode/` (not the repo) and read its `.d.ts` files for: the hook that injects system context (`event.system` or equivalent), `tool.execute.before`, and the event/message type carrying cost and tokens. (b) Open `~/.local/share/opencode/opencode.db` read-only (`node:sqlite` with `{readOnly: true}` or `sqlite3 -readonly`) and read ONLY `sqlite_master`, `PRAGMA table_info`, and cost/token column names. If cost lives inside a JSON column, list key names only (for example `SELECT DISTINCT j.key FROM message, json_each(message.data) j`), never values; otherwise rely on the type definitions. Honour `OPENCODE_DB` as the override. (c) Write findings under `## OpenCode plugin API` and `## OpenCode cost fields`, with a minimal plugin snippet that type-checks against the pinned package as evidence. (d) **Save `tests/fixtures/opencode-events.json`**: one event per shape (cost-bearing assistant message, a system-context hook input, a `tool.execute.before` input) with field names taken from the type definitions and fake values; label it "synthetic - from pinned type definitions" in `fixtures/README.md`.
- [ ] **Step 8: Decide.** Under `## Decision: Task 8 GO/NO-GO`, write GO only if the pinned package exposes all three hooks with verified names (system-context injection, `tool.execute.before`, a cost/token-bearing event) and the cost/token field names are confirmed; otherwise NO-GO (Task 8 moves to v1.1) with the reason. Record any live-only checks as "pending human".
- [ ] **Step 9: Commit**

```bash
git add scripts/spike docs/spike tests/fixtures
git commit -m "docs: spike findings and synthetic-from-docs fixtures"
```

**Verification:** `ls tests/fixtures` shows 4 JSON files (`statusline-full`, `statusline-no-rate-limits`, `statusline-five-hour-only`, `hook-userpromptsubmit`) plus `README.md`, and `opencode-events.json` when the decision is GO. `grep -c '^## ' docs/spike/2026-12-14-findings.md` prints `7`. Each fixture passes `node -e "JSON.parse(require('fs').readFileSync(process.argv[1]))" <file>`. `git status` shows no change to anything under `~/.claude`, and no OpenCode row content appears in the findings or fixtures.

---

### Task 1: Scaffold + ledger + `statusline` ingest + `snapshot` command

**Files:**
- Create: `package.json` (`"type":"module"`, `"bin":{"agent-budget":"dist/cli.js"}`, `"engines":{"node":">=22.13"}` (= `NODE_FLOOR`, from the Task 0 findings), scripts `build`/`test`/`typecheck`), `tsconfig.json`, `tsup.config.ts`, `vitest.config.ts` (with `globalSetup`), `LICENSE` (MIT)
- Modify: `.gitignore` (already exists with `.superpowers/`; APPEND `node_modules/`, `dist/`, `*.tgz`, keep the existing line)
- Create: `src/meta.ts`, `src/io.ts`, `src/cli.ts`, `src/core/{types,sqlite,migrations,ledger,clock,log,statusline}.ts`, `src/commands/{statusline,snapshot}.ts`
- Test: `tests/helpers.ts`, `tests/global-setup.ts`, `tests/ledger.test.ts`, `tests/statusline.test.ts`, `tests/snapshot.test.ts`, `tests/concurrency.test.ts`

**Interfaces:**
- Consumes: fixtures from Task 0 (`tests/fixtures/statusline-*.json`, synthetic-from-docs); Node floor from the findings.
- Produces:
```ts
// src/core/types.ts
export type Agent = 'claude-code' | 'opencode';
export type Kind = 'plan-window' | 'session-cost';
export interface NewSnapshot { ts: number; agent: Agent; kind: Kind; sessionId: string | null; model: string | null;
  costUsd: number | null; inputTokens: number | null; outputTokens: number | null;
  fiveHourPct: number | null; fiveHourResetsAt: number | null; sevenDayPct: number | null; sevenDayResetsAt: number | null }
export interface Snapshot extends NewSnapshot { id: number }
export interface Point { ts: number; value: number }          // ts = epoch seconds
// src/core/ledger.ts
export interface Ledger {
  insert(s: NewSnapshot): boolean;                           // false when dropped as a duplicate
  recent(q: { agent?: Agent; kind?: Kind; sessionId?: string; sinceTs?: number; limit?: number }): Snapshot[]; // with `limit`: the NEWEST N rows, returned ts ascending
  dailyCostSeries(agent: Agent | undefined, dayStartTs: number): Point[];  // cumulative $ today, one point per `session-cost` row ONLY
  close(): void;
}
export const MIN_DUP_INTERVAL_SEC = 30;
export function openLedger(path?: string): Ledger;           // default defaultDbPath(); creates dirs; busy_timeout=5000 FIRST, then WAL, then migrate
export function defaultDbPath(env?: NodeJS.ProcessEnv): string; // AGENT_BUDGET_DB | $XDG_DATA_HOME/agent-budget/ledger.db | ~/.local/share/agent-budget/ledger.db
export function startOfLocalDay(nowSec: number): number;
// src/core/statusline.ts
export interface ParsedStatusline { sessionId: string | null; model: string | null; costUsd: number | null;
  fiveHour: { pct: number; resetsAt: number } | null; sevenDay: { pct: number; resetsAt: number } | null }
export function parseStatusline(raw: string): ParsedStatusline | null;   // null = unusable input; never throws
export function ingestStatusline(l: Ledger, p: ParsedStatusline, nowSec: number): number; // rows written
export function compactLine(p: ParsedStatusline): string;    // e.g. "5h 42% · 7d 10% · $1.23"; pct rounded to integer, cost to 2 decimals; "" if nothing known
// src/io.ts, src/cli.ts, src/core/clock.ts, src/core/log.ts
export interface Io { stdin(): Promise<string>; stdout(s: string): void; stderr(s: string): void; env: NodeJS.ProcessEnv }
export type CommandFn = (args: string[], io: Io) => Promise<number>;   // returns exit code
export function main(argv: string[], io: Io): Promise<number>;
export function nowSec(env?: NodeJS.ProcessEnv): number;     // AGENT_BUDGET_NOW wins (including "0": test `!== undefined`, not truthiness), else Date.now()/1000 floored
export function logError(err: unknown, ctx: string, env?: NodeJS.ProcessEnv): void;  // never throws; appends to `dirname(defaultDbPath(env))/errors.log` (the DATA dir, so tests that set only AGENT_BUDGET_DB find it); caps at 256 KB
export function runGuarded(fn: () => Promise<number>, o: { ctx: string; env?: NodeJS.ProcessEnv; onError?: number }): Promise<number>; // the one fail-open wrapper: catch -> logError -> return o.onError ?? 0. Used by statusline, hook, snapshot
// src/meta.ts
export const PKG_NAME = 'agent-budget';
export const NODE_FLOOR = '>=22.13';                         // single source for package.json engines, Task 9 test and CI
export const OUR_COMMAND_RE: RegExp;                          // = /agent-budget\S*\s+(statusline|hook)\b|\bdist\/cli\.js"?\s+(statusline|hook)\b/ ; matches `agent-budget statusline`, `node "/x/dist/cli.js" statusline --chain`, `node "/x/agent-budget-v1/dist/cli.js" hook`; not `ccusage statusline`
```
Ledger semantics: `plan-window` rows set `costUsd` and `sessionId` to null; `session-cost` rows carry cost and session; `ingestStatusline` therefore writes up to two rows per call and the daily total never double counts.

Schema v1 (`MIGRATIONS[0]`): table `snapshots(id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, agent TEXT NOT NULL CHECK(agent IN ('claude-code','opencode')), kind TEXT NOT NULL CHECK(kind IN ('plan-window','session-cost')), session_id TEXT, model TEXT, cost_usd REAL, input_tokens INTEGER, output_tokens INTEGER, five_hour_pct REAL, five_hour_resets_at INTEGER, seven_day_pct REAL, seven_day_resets_at INTEGER)`, indexes `(agent,kind,ts)` and `(session_id,ts)`; `PRAGMA user_version = 1`.

CLI contract: `agent-budget statusline [--silent]` (stdin = Claude Code JSON; stdout = compact line unless `--silent`; always exit 0; calls `logError` when stdin is non-empty but unparseable, logs nothing for empty stdin). `agent-budget snapshot --agent <a> --session <id> --cost <usd> [--input-tokens n] [--output-tokens n] [--model m]` writes a `session-cost` row; exit 0 on success, exit 2 on bad arguments (this is not a hook; it may complain).

- [ ] **Step 1: Scaffold.** Create the config files listed above (`.gitignore`: append, do not overwrite). `tsup`: entry `src/cli.ts`, format `esm`, `splitting: true`, `banner` `#!/usr/bin/env node`, external `@modelcontextprotocol/sdk`. Install: `npm i zod @modelcontextprotocol/sdk` and `npm i -D typescript vitest tsup @types/node`. `tests/global-setup.ts` runs `npm run build` once. `tests/helpers.ts` exports `tmpDb(): {path: string; cleanup(): void}`, `loadFixture(name: string): string`, `fakeIo(stdin?: string, env?: NodeJS.ProcessEnv): Io & {out: string; err: string}`, and `runCli(args: string[], o?: {stdin?: string; env?: NodeJS.ProcessEnv}): Promise<{stdout: string; stderr: string; code: number; ms: number}>` that spawns `node dist/cli.js`.
- [ ] **Step 2: Write failing ledger tests** in `tests/ledger.test.ts`:
  - `opens a fresh db at user_version 1 with the snapshots table`: `PRAGMA user_version` is 1.
  - `insert then recent returns ts-ascending rows filtered by agent and kind`
  - `drops an identical row for the same agent/kind/session within MIN_DUP_INTERVAL_SEC (30) but keeps it at 31s or when a value changes`: `insert` returns `false` then `true`.
  - `dailyCostSeries sums per-session cost since local midnight`: sessions A ($1.00 then $3.00) and B ($0.50) after `dayStart` give the last point `3.5`. A session that had $2.00 before `dayStart` and $2.75 after contributes `0.75`.
  - `recent({limit:2}) returns the NEWEST 2 rows, ts ascending`.
  - `plan-window rows carry null cost_usd/session_id (via ingestStatusline) and dailyCostSeries counts only session-cost rows` (one statusline call writes 2 rows; the daily total equals the cost once).
  - `rejects an unknown agent value` (CHECK constraint throws from `insert`; `statusline` must never pass one).
- [ ] **Step 3: Write failing statusline tests** in `tests/statusline.test.ts` (Review Focus 1):
  - `parses the full fixture`: `fiveHour.pct`, `fiveHour.resetsAt`, `costUsd`, `sessionId` equal the fixture's values. `model` is a string whether the payload gave a string or `{id, display_name}`.
  - `empty stdin, "{", "null", "[]", "42" and 5 MB of garbage all return null from parseStatusline`
  - `no rate_limits (API-key user): writes only a session-cost row, no plan-window row`
  - `only five_hour present: writes a plan-window row with sevenDay* null`
  - `non-numeric, negative or NaN used_percentage drops that window, keeps the rest`
  - `cost without session_id writes no session-cost row but still writes the plan-window row`
  - `unknown extra fields are ignored`
  - `command: malformed non-empty input exits 0, writes nothing, prints nothing and logs to errors.log` (read at `dirname(AGENT_BUDGET_DB)/errors.log`); `empty stdin exits 0 and logs nothing`.
  - `command --silent prints nothing; default prints compactLine`: the test builds its own stdin JSON with `used_percentage 42`, `seven_day 10`, `total_cost_usd 1.23` (not the fixture's arbitrary values) and expects exactly `5h 42% · 7d 10% · $1.23`.
  - `command with an unwritable AGENT_BUDGET_DB path still exits 0` (fail-open).
- [ ] **Step 4: Write failing `tests/snapshot.test.ts`**: `snapshot --agent opencode --session s1 --cost 0.42 --input-tokens 100` writes one `kind='session-cost', agent='opencode'` row with `cost_usd=0.42`. `missing --cost exits 2 and writes nothing`. `--agent bogus exits 2`.
- [ ] **Step 5: Write failing `tests/concurrency.test.ts`** (Review Focus 5): `8 processes x 25 snapshot calls against one fresh db path all exit 0 and leave exactly 200 rows` (distinct session ids so nothing dedups). `6 processes opening a fresh db simultaneously all succeed and user_version is 1`.
- [ ] **Step 6: Run to verify fail.** Run: `npx vitest run` — Expected: FAIL. `globalSetup` runs `npm run build`, so a build failure (modules not found) counts as the red phase; do not weaken `globalSetup`.
- [ ] **Step 7: Implement.** `sqlite.ts` loads `node:sqlite` via `createRequire(import.meta.url)` and filters the SQLite ExperimentalWarning around the require. `openLedger` sets `PRAGMA busy_timeout=5000` BEFORE `PRAGMA journal_mode=WAL` (switching to WAL takes a lock). `migrate(db)` runs each pending migration in `BEGIN IMMEDIATE` and re-reads `user_version` after taking the lock, so racing openers cannot double-apply. `insert` retries once on a busy error. The `dailyCostSeries` baseline is the session's last cost before `dayStart` (0 if none), and each contribution is `max(0, cost - baseline)`. `parseStatusline` is a permissive zod schema with per-field coercion (an invalid field becomes null). `cli.ts` maps command name to `() => import('./commands/<name>.js')` and calls the module's `default` export (a `CommandFn`); unknown or missing command prints usage and returns 2. `commands/statusline.ts` runs its body inside `runGuarded` (so it logs and returns 0), and calls `logError` itself when `parseStatusline` returns null on non-empty stdin. `snapshot` uses `runGuarded` with `onError: 2` only around its IO, not argument validation.
- [ ] **Step 8: Run to verify pass.** Run: `npx vitest run` — Expected: all PASS. `npm run typecheck` — Expected: no errors.
- [ ] **Step 9: Smoke.** Run: `npm run build && echo '{}' | node dist/cli.js statusline; echo "exit=$?"` — Expected: `exit=0`, empty stdout. Record the median `ms` of 10 `runCli(['statusline'])` calls in the task report; `parseStatusline` uses zod on the hottest path, so if the median exceeds ~150 ms replace the schema with a hand-written coercer (signature unchanged).
- [ ] **Step 10: Commit**

```bash
git add -A && git commit -m "feat: scaffold, sqlite ledger with migrations, statusline ingest, snapshot command"
```

---

### Task 2: Forecast (EWMA burn rate, time-to-limit, dollar mode)

**Files:**
- Create: `src/core/forecast.ts`
- Test: `tests/forecast.test.ts`

**Interfaces:**
- Consumes: `Point`, `Snapshot` (Task 1 `types.ts`). Constants `MIN_SAMPLES`, `MIN_SPAN_SEC`, `MAX_GAP_SEC` are the defaults below (Task 0 recorded cadence as UNVERIFIED, so they are unchanged). They are exported and tests/CLI text derive every number from them; retuning later is a one-place change.
- Produces (pure, no IO, no clock reads):
```ts
export const MIN_SAMPLES = 3, MIN_SPAN_SEC = 300, MAX_GAP_SEC = 1800, HALF_LIFE_SEC = 1800;
export const WINDOW_SEC = { five_hour: 18000, seven_day: 604800 } as const;
export type WindowName = keyof typeof WINDOW_SEC;
export type ForecastStatus = 'ok' | 'no-burn' | 'insufficient-data' | 'stale' | 'expired' | 'clock-skew' | 'at-limit';
export interface Forecast { status: ForecastStatus; current: number | null; limit: number;
  burnPerHour: number | null; secondsToLimit: number | null; hitsBeforeReset: boolean | null }
export function windowPoints(rows: Snapshot[], w: WindowName, resetsAt: number): Point[]; // rows whose w-resets_at is within 120 s of resetsAt and pct non-null
export function ewmaBurn(points: Point[]): number | null;   // units per SECOND; null if no usable pair
export function forecastWindow(points: Point[], o: { limit: number; resetsAt: number; nowSec: number; windowSec: number }): Forecast;
export function forecastDollars(points: Point[], o: { limit: number; nowSec: number; periodEndSec: number | null }): Forecast; // same engine, minus the window checks
```

- [ ] **Step 1: Write failing tests** in `tests/forecast.test.ts`. Tests import `MIN_SAMPLES`, `MIN_SPAN_SEC`, `MAX_GAP_SEC` and build series from them where a title cites a constant (titles below show the default values). Base series `S = [{ts:0,value:10},{ts:600,value:20},{ts:1200,value:30}]` (600 s steps, which satisfy the defaults), `now=1200`, `limit=100`, `windowSec=18000`:
  - `ewmaBurn of a constant 1%/min series is 1/60 per second` (`toBeCloseTo(1/60, 6)`).
  - `ewmaBurn is order-sensitive and bounded`: for points at pct 0, 10, 20, 60 (ts 0/600/1200/1800; segment rates 10/600, 10/600, 40/600 per s) the result is strictly between `10/600` and `40/600`; the reversed-rate series (40, 10, 10 per 600 s) yields a strictly LOWER result than the faster-recent series (about 28.9 vs 16.2 per 600 s). Do not change the recurrence to fit a stronger claim (the seed weight of the oldest segment is ~0.89 at a 5-min span, so early forecasts lag; recorded as a known v1 limitation in the findings, not fixed).
  - `ewmaBurn clamps a decreasing value to zero rate`: `[{0,50},{600,49}]` returns `0`.
  - `forecastWindow ok`: `resetsAt=now+7200` gives `{status:'ok', current:30, burnPerHour:60, secondsToLimit:4200, hitsBeforeReset:true}`. With `resetsAt=now+3600` gives `hitsBeforeReset:false`.
  - `sparse snapshots degrade gracefully (Task 0 cadence is unverified)`: 3 points spaced 1700 s apart (each gap <= MAX_GAP_SEC) with `now` right after still returns a finite `ok`/`no-burn`/`at-limit`; 2 points or a latest point older than MAX_GAP_SEC returns `insufficient-data` or `stale`, never `NaN`.
  - `forecastWindow zero burn`: three points all `30` gives `status:'no-burn'`, `secondsToLimit:null`, `burnPerHour:0`.
  - `forecastWindow at limit`: current `100` gives `status:'at-limit'`, `secondsToLimit:0`.
  - **Review Focus 4**, each asserting no field is `NaN`, `Infinity` or negative:
    - `fewer than MIN_SAMPLES (3) points → insufficient-data`, and `[]` → `insufficient-data` with `current:null`.
    - `3 points spanning < MIN_SPAN_SEC (300) → insufficient-data`.
    - `resetsAt <= nowSec → expired` (for example `resetsAt = now - 1`).
    - `resetsAt more than windowSec + 3600 ahead of now → clock-skew`. Also `a point with ts > now + 120 → clock-skew`.
    - `latest point older than MAX_GAP_SEC (1800) before now → stale`, but `current` is still reported.
    - `a gap > MAX_GAP_SEC inside the series: only the trailing contiguous run feeds the EWMA`: an earlier burst at 10%/min followed by a 2 h gap and a 0.5%/min run yields about `30` `burnPerHour`, not a blend.
    - `duplicate timestamps (dt = 0) are skipped, not divided by`.
  - `windowPoints drops rows from a previous window`: rows with `fiveHourResetsAt` 1000 and 19000 and `resetsAt=19000` returns only the second group. Rows within 120 s of `resetsAt` (jitter) are kept.
  - **API-key path (Review Focus 1):** `windowPoints([session-cost rows only], 'five_hour', x)` returns `[]`, and `forecastDollars` over `[{0,0.5},{600,1.0},{1200,1.5}]` with `limit:5`, `now:1200`, `periodEndSec:null` gives `{status:'ok', current:1.5, burnPerHour:3, secondsToLimit:4200, hitsBeforeReset:null}`.
- [ ] **Step 2: Run to verify fail.** Run: `npx vitest run tests/forecast.test.ts` — Expected: FAIL (module not found).
- [ ] **Step 3: Implement the signatures in `src/core/forecast.ts`.** Both forecasters share one private `run(points, ...)`. Check order: no points or fewer than `MIN_SAMPLES` or span `< MIN_SPAN_SEC` is `insufficient-data`; then `clock-skew`; then `expired` (window only); then `stale`; then `at-limit`; then burn. `ewmaBurn` over the trailing contiguous run (consecutive gaps `<= MAX_GAP_SEC`):

```ts
// r_i = max(0, v_i - v_{i-1}) / dt_i  (skip dt = 0);  rate starts at r_1
// for i >= 2:  a = 1 - 0.5 ** (dt_i / HALF_LIFE_SEC);  rate = a * r_i + (1 - a) * rate
```
  `secondsToLimit = Math.ceil((limit - current) / rate)` when `rate > 0`. `burnPerHour = rate * 3600`. `hitsBeforeReset = secondsToLimit < resetsAt - nowSec` (null if no end).
- [ ] **Step 4: Run to verify pass.** Run: `npx vitest run tests/forecast.test.ts` — Expected: all PASS.
- [ ] **Step 5: Commit**

```bash
git add src/core/forecast.ts tests/forecast.test.ts
git commit -m "feat: EWMA forecast for plan windows and dollar budgets"
```

---

### Task 3: Config, budget report, and the Claude Code `hook` command

(Config loading lands here, not in Task 6, because the hook is its first consumer; Task 6 adds the `config` command.)

**Files:**
- Create: `src/core/config.ts`, `src/core/budget.ts`, `src/core/format.ts`, `src/core/views.ts`, `src/core/hook.ts`, `src/commands/hook.ts`
- Modify: `src/cli.ts` (register `hook`)
- Test: `tests/config.test.ts`, `tests/budget.test.ts`, `tests/format.test.ts`, `tests/views.test.ts`, `tests/hook.test.ts`, `tests/hook.e2e.test.ts`

**Interfaces:**
- Consumes: `Ledger`, `startOfLocalDay`, `Agent`, `Snapshot` (Task 1); `Forecast`, `ForecastStatus`, `forecastWindow`, `forecastDollars`, `windowPoints`, `WINDOW_SEC` (Task 2); `nowSec`, `logError`, `runGuarded`, `Io`, `CommandFn` (Task 1); fixture `hook-userpromptsubmit.json` (Task 0: has `hook_event_name`, `session_id`).
- Produces:
```ts
// src/core/config.ts
export interface Config { version: 1; onFailure: 'allow' | 'block'; warnAtPercent: number;
  budgets: { sessionUsd?: number; dailyUsd?: number };
  hardCaps: { fiveHourPercent?: number; sevenDayPercent?: number; sessionUsd?: number; dailyUsd?: number } }
export const DEFAULT_CONFIG: Config;  // { version:1, onFailure:'allow', warnAtPercent:80, budgets:{}, hardCaps:{} }
export function configPath(env?: NodeJS.ProcessEnv): string;  // AGENT_BUDGET_CONFIG | $XDG_CONFIG_HOME/agent-budget/config.json | ~/.config/agent-budget/config.json
export function loadConfig(env?: NodeJS.ProcessEnv): { config: Config; error: string | null }; // never throws; missing file = defaults, error null; invalid = defaults + error
// src/core/budget.ts
export type Scope = 'five_hour' | 'seven_day' | 'session' | 'daily';
export type Unit = 'percent' | 'usd';
export interface BudgetItem { agent: Agent; scope: Scope; unit: Unit; used: number; limit: number | null;
  remaining: number | null; resetsAt: number | null; hardCap: number | null; forecast: Forecast | null }
export interface Report { generatedAt: number; items: BudgetItem[] }
export const SESSION_STALE_SEC = 21600;
export function buildReport(l: Ledger, cfg: Config, nowSec: number, q?: { agent?: Agent; sessionId?: string }): Report;
export interface CapBreach { agent: Agent; scope: Scope; unit: Unit; used: number; cap: number; message: string }
export function findHardCapBreach(r: Report): CapBreach | null;
// src/core/format.ts
export function formatDuration(sec: number): string;
export function formatBudgetLine(r: Report, warnAtPercent: number): string;  // "" when no item has a non-null `limit` AND there is no plan-window (five_hour/seven_day) item (an API-key user with no budgets gets nothing injected)
export const MAX_CONTEXT_CHARS = 10000;
// src/core/views.ts  (pure; the stable `forecast --json` schema; src/mcp/views.ts re-exports it)
export interface ForecastItemView { scope: Scope; unit: Unit; status: ForecastStatus; used: number; current: number | null; limit: number | null;
  hardCap: number | null; burnPerHour: number | null; secondsToLimit: number | null; hitsBeforeReset: boolean | null }
export interface ForecastView { generatedAt: number; agents: Array<{ agent: Agent; forecasts: ForecastItemView[] }> }
export function forecastView(r: Report): ForecastView;   // keeps items with a forecast OR a non-null hardCap (forecast null -> status 'insufficient-data', current = used, limit null, rest null); omits all others
// src/core/hook.ts
export interface HookResult { exitCode: 0 | 2; stdout: string; stderr: string }
export function runHook(rawStdin: string, d: { ledger: Ledger; config: Config; nowSec: number }): HookResult;
```
`buildReport` rules: for every agent that has rows (or only `q.agent`), plan windows come from the newest `plan-window` row (`recent({agent, kind:'plan-window', limit: 200})`: `limit` returns the NEWEST rows, the last element is the current one, and the series feeds `windowPoints`); `five_hour`/`seven_day` items have `unit:'percent'`, `limit:100`, `remaining:100-used` (floored at 0), `hardCap` from `hardCaps.fiveHourPercent`/`sevenDayPercent`, `forecast` from `forecastWindow`. A window whose `resetsAt <= nowSec` is omitted. `session` item: latest `session-cost` cost for `q.sessionId`, or else for the agent's newest session if its row is newer than `SESSION_STALE_SEC`; `limit` = `budgets.sessionUsd ?? null`, `hardCap` from `hardCaps.sessionUsd`; forecast via `forecastDollars` only when `limit` is set. The item is present whenever there is a session row, whether or not a limit or cap exists. `daily` item: last value of `dailyCostSeries(agent, startOfLocalDay(now))`, present when there are rows today; `limit` = `budgets.dailyUsd ?? null`, `hardCap` from `hardCaps.dailyUsd`; `periodEndSec = dayStart + 86400`. `findHardCapBreach` ignores items with null `hardCap` and breaches when `used >= hardCap`.

Line format (exact): `"[agent-budget] "` + segments joined by `" | "`. Segments: `5h: 42% used, resets in 2h10m`, `7d: 10% used, resets in 4d4h`, `session: $1.23 of $5.00`, `today: $4.10 of $10.00` (`session: $1.23` / `today: $4.10` when there is no limit, but only when the line is non-empty under the rule on `formatBudgetLine`: API-key users with no budgets get `""`, since a dollar forecast needs a user-set budget). When `forecast.status==='ok' && hitsBeforeReset` append `, limit in ~1h10m`. If any item with a limit has `used/limit*100 >= warnAtPercent`, the prefix becomes `"[agent-budget] WARNING: "`. Truncate to `MAX_CONTEXT_CHARS`.

Hook stdout (only when the line is non-empty): `{"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":"<line>"}}`. Block: `exitCode 2`, empty stdout, stderr `agent-budget: hard cap reached (<message>). Raise or remove hardCaps in <configPath> to continue.`

- [ ] **Step 1: Write failing `tests/config.test.ts`:**
  - `missing file returns DEFAULT_CONFIG with error null` (and `warnAtPercent === 80`, `onFailure === 'allow'`, `hardCaps` is `{}`).
  - `valid file merges over defaults`.
  - `invalid JSON returns defaults, a non-null error and NO hard caps`.
  - `unknown key (typo "hardcaps") is an error and falls back to defaults`.
  - `negative cap or warnAtPercent 0 or 101 is rejected`.
  - `AGENT_BUDGET_CONFIG wins over XDG_CONFIG_HOME`.
- [ ] **Step 2: Write failing `tests/format.test.ts`:** `formatDuration(7800) === '2h10m'`, `(2700) === '45m'`, `(30) === '<1m'`, `(360000) === '4d4h'`. `formatBudgetLine` for a hand-built report (five_hour 42%, resetsAt now+7800; session 1.23 of 5) equals `[agent-budget] 5h: 42% used, resets in 2h10m | session: $1.23 of $5.00`. At 85% with `warnAtPercent 80` it starts with `[agent-budget] WARNING: `. `empty report → ""`. `session-only report with limit null on every item → ""`; the same report plus a five_hour item gives `... | session: $1.23`. A hand-built report with 500 items (line well over 10 000 chars) is cut to exactly `10000` chars.
- [ ] **Step 3: Write failing `tests/budget.test.ts`** (ledger seeded via `tmpDb()`, TZ=UTC):
  - `claude subscriber: five_hour/seven_day items with unit percent, limit 100, remaining 58 for used 42`.
  - `per-agent isolation: opencode session-cost rows never appear under claude-code and no combined item exists` (`items.every(i => i.agent === ...)`, with `q.agent` filtering).
  - **API-key user (Review Focus 1):** only session-cost rows and `budgets.sessionUsd=5` gives one `session` item with `unit:'usd'`, `remaining` `3.5` for cost 1.5, and no percent items. With no budgets configured gives `limit:null`, `remaining:null`, `forecast:null`.
  - `daily item sums sessions since local midnight and uses budgets.dailyUsd`.
  - **Review Focus 4:** `window with resetsAt in the past is omitted and never breaches a cap even at 95% vs cap 90`. `a future-dated snapshot yields forecast.status 'clock-skew', not a throw` (seed at least `MIN_SAMPLES` points spanning at least `MIN_SPAN_SEC` with the last at `now + 200`, otherwise `insufficient-data` wins the check order). `a single snapshot yields forecast.status 'insufficient-data' but used/remaining are still reported`.
  - `a session item with hardCaps.sessionUsd set but no budgets.sessionUsd is present with limit null, hardCap 2, forecast null` (feeds `forecastView`).
  - `findHardCapBreach: null when hardCaps is empty even at 99%`. `five_hour 92 vs fiveHourPercent 90 → message contains "5h"`. `session $5.00 vs sessionUsd cap 5 → breach (>=)`.
- [ ] **Step 3b: Write failing `tests/views.test.ts`** for `forecastView`:
  - `forecastView omits a session item with no limit and no hardCap, and keeps five_hour with status "insufficient-data" (not omitted, not NaN)`.
  - `a session item with hardCap but forecast null is kept: {status:'insufficient-data', used, current: used, limit: null, hardCap}`.
  - `every item carries used and hardCap; empty report → agents: []`.
  - `a populated five_hour item (3 seeded points) equals {scope:'five_hour', unit:'percent', status:'ok', used:30, current:30, limit:100, hardCap:null, burnPerHour:60, secondsToLimit:4200, hitsBeforeReset:true}` (seed with `now=1200`, points 10/20/30 at ts 0/600/1200, `fiveHourResetsAt=8400`).
- [ ] **Step 4: Write failing `tests/hook.test.ts`** using the `hook-userpromptsubmit.json` fixture, with `session_id` patched to `sess-1`:
  - `injects the budget line via hookSpecificOutput.additionalContext`: `JSON.parse(stdout).hookSpecificOutput.additionalContext` starts with `[agent-budget] ` and `hookEventName === 'UserPromptSubmit'`, `exitCode 0`.
  - `warns at warnAtPercent (default 80): five_hour 85% → context contains "WARNING"`. At 79% it doesn't.
  - `no hard cap set: blocking never happens even at 99% (exit 0)`.
  - `hard cap fiveHourPercent 90 and usage 92 → exitCode 2, stdout "", stderr contains "hard cap reached"`.
  - `hard cap sessionUsd 2 and session cost 2.5 → exit 2`.
  - `empty ledger → exit 0, stdout ""`.
  - `API-key ledger without budgets → exit 0, stdout ""` (rule on `formatBudgetLine`; the budget test still reports a `session` item with `limit: null`). With `budgets.sessionUsd=5` the context contains `session: $1.50 of $5.00`.
  - `non-UserPromptSubmit event name → exit 0, stdout ""`.
  - `malformed stdin ("", "{", "[]") → exit 0, stdout ""`.
  - (The hook-level "never exceeds 10000 chars" test is dropped: a <300-char line cannot fail it. The cap is covered by the `formatBudgetLine` 20 000-char test in `format.test.ts`.)
- [ ] **Step 5: Write failing `tests/hook.e2e.test.ts`** (uses `runCli`, env `AGENT_BUDGET_DB`, `AGENT_BUDGET_CONFIG`, `AGENT_BUDGET_NOW`):
  - `fail-open: a db path that is a corrupt file (random bytes) → exit 0, empty stdout, errors.log written at dirname(AGENT_BUDGET_DB)/errors.log`.
  - `fail-open: invalid config file → exit 0 and NO block even when the db holds 99%`.
  - `onFailure "block" set explicitly + corrupt db → exit 2`. Default config + corrupt db → exit 0.
  - `hook while 4 concurrent statusline/snapshot writers run → every invocation exits 0 with valid JSON or empty stdout` (Review Focus 5).
  - `latency: median wall time of 10 runs of the hook is < 250 ms` (soft regression guard; print the median in the test title; if CI proves flaky raise to 400 ms rather than delete). The spec target is 50–80 ms for Node startup, so the margin covers CI noise.
- [ ] **Step 6: Run to verify fail.** Run: `npx vitest run tests/config.test.ts tests/format.test.ts tests/budget.test.ts tests/views.test.ts tests/hook.test.ts tests/hook.e2e.test.ts` — Expected: FAIL (modules not found).
- [ ] **Step 7: Implement** `config.ts` (zod `.strict()` schema, `loadConfig` catches every error), `budget.ts`, `format.ts`, `hook.ts` (parse stdin, require `hook_event_name === 'UserPromptSubmit'`, `buildReport({agent:'claude-code', sessionId})`, breach then exit 2, otherwise inject) and `commands/hook.ts`. The command: loads config; on any thrown error calls `logError`, then returns `config.onFailure === 'block' ? 2 : 0` with empty stdout. Implementation: first read `onFailure` from the config file with a separate guarded call (a broken config still yields the default `allow`), then run the body inside `runGuarded(fn, {ctx:'hook', env, onError: onFailure === 'block' ? 2 : 0})`. Add `hook` to the `cli.ts` dispatcher. `forecastView` is implemented in `core/views.ts`.
- [ ] **Step 8: Run to verify pass.** Run: `npm test` — Expected: all PASS. `npm run typecheck` — no errors.
- [ ] **Step 9: Manual smoke.** Run: `npm run build && AGENT_BUDGET_DB=/tmp/ab.db node dist/cli.js hook < tests/fixtures/hook-userpromptsubmit.json; echo "exit=$?"` — Expected: `exit=0` and empty stdout (empty ledger).
- [ ] **Step 10: Commit**

```bash
git add -A && git commit -m "feat: config, budget report and fail-open UserPromptSubmit hook"
```

---

### Task 4: `init` / `uninstall` and statusline chaining

**Files:**
- Create: `src/core/settings.ts`, `src/core/chain.ts`, `src/commands/init.ts` (exports `runInit`, `runUninstall`), `src/commands/uninstall.ts` (3 lines: `export { runUninstall as default } from './init.js'`; `cli.ts` imports `./commands/<name>.js`, so `uninstall` needs its own file)
- Modify: `src/commands/statusline.ts` (add `--chain`), `src/cli.ts` (register `init`, `uninstall`)
- Test: `tests/settings.test.ts`, `tests/chain.test.ts`, `tests/init.e2e.test.ts`

**Interfaces:**
- Consumes: `OUR_COMMAND_RE`, `PKG_NAME` (Task 1 `meta.ts`); `parseStatusline`, `ingestStatusline`, `compactLine`, `openLedger`, `nowSec`, `logError`, `runGuarded` (Task 1); `configPath` (Task 3 `config.ts`; this task's `statePath` is its sibling `install.json`); `Io`, `CommandFn`.
- Produces:
```ts
// src/core/chain.ts
export const CHAIN_TIMEOUT_MS = 2000, CHAIN_MAX_OUTPUT = 65536;
export function runChained(command: string, stdin: string, o?: { timeoutMs?: number; cwd?: string }): Promise<{ output: string; ok: boolean }>; // never rejects; spawns `sh -c`; kills the process group on timeout; output truncated to CHAIN_MAX_OUTPUT
// src/core/settings.ts
export type Mode = 'chain' | 'silent' | 'compact';          // what our statusline command does when the user has no/another statusLine
export interface InstallState { version: 1; previousStatusLine: { type: string; command: string; padding?: number } | null; backupPath: string | null; installedAt: number }
export interface Plan { changed: boolean; next: Record<string, unknown>; state: InstallState | null; actions: string[] } // actions = human-readable lines for --dry-run
export function planInstall(current: Record<string, unknown>, o: { cliPath: string; mode: Mode; nowSec: number; statusline: boolean; hook: boolean; state: InstallState | null }): Plan;
// `state` = the existing install.json (or null). If the current statusLine is already ours, `plan.state.previousStatusLine` is carried over from `o.state` and never reset to null or to our own command. `statusline:false` / `hook:false` skip that entry (`--no-statusline` / `--no-hook`).
export function planUninstall(current: Record<string, unknown>, state: InstallState | null): Plan;
export function settingsPath(env?: NodeJS.ProcessEnv): string;   // $CLAUDE_CONFIG_DIR/settings.json | ~/.claude/settings.json
export function statePath(env?: NodeJS.ProcessEnv): string;      // dirname(configPath(env))/install.json
export function readState(env?: NodeJS.ProcessEnv): InstallState | null;   // null on missing/corrupt; never throws
export function writeState(env: NodeJS.ProcessEnv, s: InstallState | null): void; // atomic (tmp + rename); null deletes the file. Called by `commands/init.ts` AFTER `applyPlan` succeeds
export function applyPlan(file: string, plan: Plan, o: { nowSec: number }): { backupPath: string | null }; // timestamped backup "<file>.agent-budget-bak-<nowSec>" then atomic write (tmp + rename)
```
CLI: `agent-budget init [--dry-run] [--silent | --chain | --no-statusline] [--no-hook] [--yes]`, `agent-budget uninstall [--dry-run]`. Defaults: if the user has an existing `statusLine` that is not ours, mode is `chain` (never silently replace it); if none, mode is `compact`. `--silent` forces the silent collector. `--no-hook` and `--no-statusline` map to `statusline:false` / `hook:false`. The installed `statusLine.command` is `node "<cliPath>" statusline [--silent|--chain]`; the hook entry is `{ "hooks": { "UserPromptSubmit": [ { "hooks": [ { "type": "command", "command": "node \"<cliPath>\" hook", "timeout": 5 } ] } ] } }` (the shape is the documented one recorded in Task 0 `## Hook payload shape` (b); live acceptance by Claude Code is pending human). In `--chain` mode the original command is stored in `install.json` (not on our command line, to avoid shell-quoting bugs), and `statusline --chain` reads it. `cliPath` is `fs.realpathSync(process.argv[1])`. If it contains `/_npx/`, `init` prints a warning recommending `npm i -g` (the npx cache can be evicted) and exits 1 without writing anything, unless `--yes` is given; `--yes` skips only that confirmation (init never prompts).

- [ ] **Step 1: Write failing `tests/settings.test.ts`** (pure plans; Review Focus 2):
  - `empty object {} → adds statusLine (mode compact) and hooks.UserPromptSubmit, changed true, state.previousStatusLine null`.
  - `existing foreign statusLine → mode chain, previousStatusLine preserved verbatim in state, statusLine.command is ours with "--chain"`.
  - `idempotent: planInstall on the output of planInstall → changed false, next deep-equals current`.
  - `foreign UserPromptSubmit hooks and unrelated top-level keys (permissions, env, a second hook event) are deep-equal in next`. Our entry is appended to the `UserPromptSubmit` array, not replacing it.
  - `existing statusLine that is already ours with a different cliPath, planInstall called with state {previousStatusLine: X} → command updated and plan.state.previousStatusLine is still X (not null, not our command)`.
  - `OUR_COMMAND_RE test table: matches 'agent-budget statusline', 'node "/x/dist/cli.js" statusline --chain', 'node "/x/agent-budget-v1/dist/cli.js" hook'; does not match 'ccusage statusline' or 'node /other/thing.js hook'` (all installed-command fixtures in these tests use the realistic `node "<cliPath>" ...` form).
  - `statusline:false → no statusLine entry; hook:false → no hooks entry`.
  - `planUninstall removes only entries matching OUR_COMMAND_RE, restores previousStatusLine, and returns a deep-equal copy of the original settings for an install→uninstall round-trip`.
  - `planUninstall with state null and a statusLine that is ours → statusLine removed, not restored`.
  - `planUninstall on settings with no trace of us → changed false`.
  - `actions lists a line per change`, and is `[]` when `changed` is false.
- [ ] **Step 2: Write failing `tests/chain.test.ts`** (Review Focus 3, using `sh` one-liners):
  - `echo hi | cat passthrough: stdin is delivered to the command, output "hi\n", ok true`.
  - `non-zero exit: ok false, output is whatever it printed`.
  - `hanging command (sleep 30) returns within timeoutMs 300 + 500 ms with ok false, and the child is gone afterwards` (process-group kill: assert via `process.kill(pid, 0)` throwing).
  - `command not found → ok false, no rejection`.
  - `output over 64 KiB is truncated to CHAIN_MAX_OUTPUT`.
- [ ] **Step 3: Write failing `tests/init.e2e.test.ts`** (`runCli` with `CLAUDE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `AGENT_BUDGET_DB` set to temp dirs; Review Focus 2 and 3):
  - `init on a missing settings.json creates it and the db-less install works`: afterwards `JSON.parse(settings).statusLine.command` matches `OUR_COMMAND_RE`.
  - `init --dry-run prints each action, writes no settings file, no backup and no install.json`.
  - `init twice: second run prints "already installed", exit 0, and the number of *.agent-budget-bak-* files is unchanged`; with a pre-existing foreign statusline, `install.json` still holds the ORIGINAL previousStatusLine after the second init.
  - `init writes install.json (next to the config file) after settings are written; with --dry-run it does not`.
  - `a cliPath containing /_npx/ without --yes: exit 1, nothing written; with --yes proceeds`.
  - `init backs up an existing settings.json byte-identically (file bytes compared) before modifying it`.
  - `uninstall is dispatched: "agent-budget uninstall" exits 0 (not module-not-found)`.
  - `invalid JSON settings.json: init exits 1 with a message naming the file, and the file is byte-identical afterwards, no backup`.
  - `settings.json that is valid JSON but not an object ([] or "x") is treated like invalid`.
  - `statusLine present but hooks key missing/null → hooks added without touching statusLine`.
  - `uninstall after init restores the original settings.json (deep-equal)`. `uninstall --dry-run changes nothing`.
  - `init --no-hook writes no hooks entry`; `--no-statusline writes no statusLine entry`.
  - **Chaining end-to-end** (build the statusline command from the real settings): with a user statusline `printf 'USER-LINE'` and fixture `statusline-full.json` on stdin: `statusline --chain` prints `USER-LINE`, and the ledger has the plan-window row.
  - `chain: user command exits 1 → statusline --chain still exits 0, ledger row written, stdout equals compactLine of the payload (fallback)`.
  - `chain: user command hangs (sleep 30) → returns in < 3500 ms with exit 0 and row written`.
  - `chain with empty or garbage stdin: the raw stdin is still passed to the user's command, nothing written to the ledger, exit 0`.
  - `statusline --chain with a missing/corrupt install.json → exit 0, prints compactLine`.
- [ ] **Step 4: Run to verify fail.** Run: `npx vitest run tests/settings.test.ts tests/chain.test.ts tests/init.e2e.test.ts` — Expected: FAIL.
- [ ] **Step 5: Implement.** `settings.ts` is pure except `applyPlan`; JSON parse failures are surfaced by `commands/init.ts` before any planning. `applyPlan` must write the backup first and abort without touching the file if the backup write fails. `chain.ts`: `spawn('sh', ['-c', command], { detached: true })`, write stdin, race a timer, `process.kill(-pid, 'SIGKILL')` on timeout. `statusline.ts` with `--chain`: write the ledger row first (inside try/catch), then `runChained(state.previousStatusLine.command, rawStdin)`, print `output` if `ok && output.trim()`, else `compactLine`; the whole body runs inside `runGuarded`. `init` calls `readState` before `planInstall` and `writeState` after `applyPlan`. Register `init` and `uninstall` in `cli.ts`; the T1 statusline tests must stay green.
- [ ] **Step 6: Run to verify pass.** Run: `npm test` — Expected: all PASS.
- [ ] **Step 7: Manual safety check.** Always with a scratch `CLAUDE_CONFIG_DIR`, never the real `~/.claude`. Run: `CLAUDE_CONFIG_DIR=$(mktemp -d) node dist/cli.js init --dry-run` — Expected: lists "add statusLine" and "add hook UserPromptSubmit", and `ls $CLAUDE_CONFIG_DIR` is empty.
- [ ] **Step 8: Commit**

```bash
git add -A && git commit -m "feat: init/uninstall with backup, idempotency, dry-run and statusline chaining"
```

---

### Task 5: MCP server (`get_remaining_budget`, `get_forecast`)

**Files:**
- Create: `src/mcp/views.ts`, `src/mcp/server.ts`, `src/commands/mcp.ts`
- Modify: `src/cli.ts` (register `mcp`)
- Test: `tests/mcp-views.test.ts`, `tests/mcp.e2e.test.ts`

**Interfaces:**
- Consumes: `buildReport`, `Report`, `BudgetItem`, `Scope`, `Unit`, `Config`, `loadConfig`, `forecastView`, `ForecastView` (Task 3); `openLedger`, `Ledger`, `nowSec`, `Agent`, `logError` (Task 1). (The MCP server shares the core in-package, spec §6; the schema is its contract.)
- Produces:
```ts
// src/mcp/views.ts
export interface RemainingView { generatedAt: number; note: string;
  agents: Array<{ agent: Agent; budgets: Array<{ scope: Scope; unit: Unit; used: number; limit: number | null; remaining: number | null; resetsAt: number | null }> }> }
export { forecastView, type ForecastView } from '../core/views.js';   // defined in Task 3 (forecast CLI must not depend on this task)
export function remainingView(r: Report): RemainingView;   // groups by agent; NEVER sums across agents; note = "Budgets are per agent and per unit; they are not a combined plan limit. Cost figures are estimates."
// src/mcp/server.ts
export function createMcpServer(deps: { openLedger: () => Ledger; config: () => Config; now: () => number }): McpServer; // handlers open and close the ledger per call
```
Tools: `get_remaining_budget` input `{ agent?: 'claude-code' | 'opencode', session_id?: string }` (zod); `get_forecast` same input. Both return one `text` content block with `JSON.stringify(view)` plus `structuredContent` equal to the view. `agent-budget mcp` serves stdio. All logging goes to stderr/`errors.log`, never stdout (stdout is the protocol channel).

- [ ] **Step 1: Write failing `tests/mcp-views.test.ts`:**
  - `remainingView groups claude-code and opencode into separate entries and has no top-level total/combined field` (`Object.keys` equality on the view).
  - `each budget carries unit: five_hour is "percent", session and daily are "usd"`.
  - `opencode-only report → agents length 1, agent "opencode", no percent scopes`.
  - `mcp/views re-exports the same forecastView function as core/views` (identity check; forecast behaviour is tested in Task 3 `views.test.ts`).
  - `empty report → agents: [] and the note string is still present`.
- [ ] **Step 2: Write failing `tests/mcp.e2e.test.ts`** using the SDK `Client` + `StdioClientTransport` spawning `node dist/cli.js mcp` with temp env:
  - `lists exactly the tools get_remaining_budget and get_forecast`.
  - `get_remaining_budget on an empty ledger returns agents [] (not an error)`.
  - `after seeding claude-code 5h 42% and opencode session $1.50 with budgets.sessionUsd 5: no-arg call returns both agents; {agent:"opencode"} returns only opencode with unit "usd" and remaining 3.5`.
  - `get_forecast with 3+ seeded snapshots returns status "ok" and a numeric secondsToLimit`.
  - `an unknown agent value is rejected with a tool error and the server keeps serving the next call`.
  - `the server never writes non-protocol bytes to stdout` (the client connects without a parse error, and a deliberately corrupt config file still lets the tools respond).
- [ ] **Step 3: Run to verify fail.** Run: `npx vitest run tests/mcp-views.test.ts tests/mcp.e2e.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement.** Use `McpServer.registerTool` from `@modelcontextprotocol/sdk` (pin the version found by `npm ls`). `createMcpServer` takes a ledger FACTORY: each tool call runs `openLedger()`, `buildReport`, then `close()` in a `finally`, so it sees other processes' writes and leaks no handle (opening runs migrations, which is acceptable); it reloads the config per call. `commands/mcp.ts` is wrapped in `runGuarded` and logs only to stderr/`errors.log`.
- [ ] **Step 5: Run to verify pass.** Run: `npm test` — Expected: all PASS.
- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat: MCP server with get_remaining_budget and get_forecast"
```

---

### Task 6: `forecast` CLI command + `config` command

**Files:**
- Create: `src/commands/forecast.ts`, `src/commands/config.ts`
- Modify: `src/cli.ts` (register `forecast`, `config`), `src/core/format.ts` (add `formatForecastTable`, which builds the "insufficient-data (need N samples over M min)" text from `MIN_SAMPLES`/`MIN_SPAN_SEC`)
- Test: `tests/forecast-cli.test.ts`, `tests/config-cli.test.ts`

**Interfaces:**
- Consumes: `buildReport`, `Report`, `formatBudgetLine`, `loadConfig`, `configPath`, `DEFAULT_CONFIG`, `forecastView`, `ForecastView` from `src/core/views.ts` (all Task 3; this task does not depend on Task 5), `MIN_SAMPLES`, `MIN_SPAN_SEC` (Task 2), `Agent`, `openLedger`, `nowSec`, `runGuarded` (Task 1).
- Produces:
```ts
// src/core/format.ts
export function formatForecastTable(r: Report): string;  // one row per item: AGENT SCOPE USED LIMIT REMAINING FORECAST
```
CLI contract: `agent-budget forecast [--agent <a>] [--json | --line]`. `--json` prints `forecastView` JSON (stdout only, schema stable; each item carries `used` and `hardCap`, see Task 3). `--line` prints `formatBudgetLine` (empty string when no data). Default prints the table. Exit 0 always except bad flags (2). `agent-budget config path` prints `configPath()`. `agent-budget config show` prints the effective config JSON, and prints any load error to stderr.

- [ ] **Step 1: Write failing `tests/forecast-cli.test.ts`** (seed with `AGENT_BUDGET_NOW=1200` as a string `"1200"`; `nowSec` must treat `AGENT_BUDGET_NOW="0"` as set, so test it once with `0`; snapshots 10%/20%/30% at ts 0/600/1200, `fiveHourResetsAt=8400`; the seed uses ts spacing and span that satisfy `MIN_SAMPLES`/`MIN_SPAN_SEC`):
  - `--json: parsed.agents[0].forecasts[0]` equals `{scope:'five_hour', unit:'percent', status:'ok', used:30, current:30, limit:100, hardCap:null, burnPerHour:60, secondsToLimit:4200, hitsBeforeReset:true}`. With `hardCaps.sessionUsd` set and a session row but no `budgets.sessionUsd`, the session item is present with `status:'insufficient-data'`, `limit:null`, `hardCap` set.
  - `default table contains "claude-code", "five_hour" and "1h10m"`.
  - `--line starts with "[agent-budget] 5h: 30% used"`.
  - `empty ledger: default prints "No data yet. Run init, then use Claude Code for a few minutes." and exits 0; --json prints {"generatedAt":...,"agents":[]}`.
  - `fewer than MIN_SAMPLES snapshots prints the insufficient-data text in the FORECAST column`; the expected string is built from the constants: `insufficient-data (need ${MIN_SAMPLES} samples over ${MIN_SPAN_SEC/60} min)`, and `formatForecastTable` builds it from the same imports.
  - `--agent bogus exits 2`.
- [ ] **Step 2: Write failing `tests/config-cli.test.ts`:** `config path prints the AGENT_BUDGET_CONFIG value`. `config show with no file prints defaults including "warnAtPercent": 80`. `config show with a broken file prints defaults on stdout and the error on stderr, exit 0`. Config file example `{"version":1,"budgets":{"sessionUsd":5,"dailyUsd":10},"hardCaps":{"fiveHourPercent":95}}` round-trips through `loadConfig` (budgets per unit, thresholds).
- [ ] **Step 3: Run to verify fail.** Run: `npx vitest run tests/forecast-cli.test.ts tests/config-cli.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement** the signatures above. The table is fixed-width with no dependency.
- [ ] **Step 5: Run to verify pass.** Run: `npm test` — Expected: all PASS.
- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "feat: forecast CLI (table/json/line) and config command"
```

---

### Task 7: README, demo script, honest limitations

**Files:**
- Create: `README.md`, `scripts/demo.sh`, `docs/demo.md`, `CONTRIBUTING.md`
- Test: `tests/readme.test.ts`, `tests/demo.e2e.test.ts`

**Interfaces:**
- Consumes: the CLI contract from Tasks 1–6 (`init`, `uninstall`, `statusline`, `hook`, `forecast`, `mcp`, `snapshot`, `config`). `AGENT_BUDGET_NOW` (`nowSec`, Task 1 `clock.ts`); `PKG_NAME` (Task 1 `meta.ts`). The demo uses synthetic statusline JSON by design (the Task 0 fixtures are synthetic too).
- Produces: `scripts/demo.sh` — seeds a temp ledger with a 5h window climbing 10%→82% over 75 simulated minutes (via `statusline` fed synthetic JSON with `AGENT_BUDGET_NOW`), then prints `forecast`, then the `hook` output an agent would see. It never touches the real `~/.claude`. `docs/demo.md` — the script a person follows to record the GIF (the GIF itself is a manual step, pending human). Tests build the expected README strings from `PKG_NAME` so Task 9's rename does not break them.

- [ ] **Step 1: Write failing `tests/readme.test.ts`.** The README must contain, as exact substrings (built from `PKG_NAME`): `npx ${PKG_NAME} init`, `shared ledger + shared MCP tool, not a unified plan limit`, a `## Limitations` heading, and each of these six bullets' keywords: `can't interrupt a turn in flight`, `list-price estimate`, `server-side and opaque`, `disable hooks`, `own history`, `cleanupPeriodDays`. Also: `MIT`, `no telemetry`, `Blocking is OFF by default`, `API-key` (degraded dollar-based mode), a `## Uninstall` section naming `agent-budget uninstall`, and a "Not in v1" list naming transcript parsing, OAuth poller, per-repo budgets. OpenCode: the README says "OpenCode support: v1.1" (Task 8, if run, updates it). Every `${PKG_NAME} <subcommand>` in README code fences must be one of `init|uninstall|statusline|hook|forecast|mcp|snapshot|config` (stops docs/CLI drift).
- [ ] **Step 2: Write failing `tests/demo.e2e.test.ts`:** `scripts/demo.sh` run with `HOME` and the `AGENT_BUDGET_*` env redirected to a temp dir exits 0, its output contains `[agent-budget] WARNING:` and `limit in ~`, and `~/.claude` under the temp HOME is untouched (no files).
- [ ] **Step 3: Run to verify fail.** Run: `npx vitest run tests/readme.test.ts tests/demo.e2e.test.ts` — Expected: FAIL.
- [ ] **Step 4: Write `scripts/demo.sh`, `README.md` (lead with the subscriber demo, the install in two commands, the MCP snippet `{"mcpServers":{"agent-budget":{"command":"npx","args":["-y","agent-budget","mcp"]}}}`, config example from Task 6, the Limitations section copied from spec section 4 "Inherent limits"), `docs/demo.md`, `CONTRIBUTING.md`** (how to run tests, how to add a fixture, the contract rule: the OpenCode plugin uses only the CLI; the MCP server shares the core code in the same package; the SQLite schema is the contract).
- [ ] **Step 5: Run to verify pass.** Run: `npm test` — Expected: all PASS. Pending human (report, do not fake): the demo GIF recording and the real-session check that the agent sees the injected line and can call `get_remaining_budget` (spec §7).
- [ ] **Step 6: Commit**

```bash
git add -A && git commit -m "docs: README with honest limitations, demo script, contributing"
```

---

### Task 8: OpenCode plugin (LAST, **CUTTABLE → v1.1**)

**Gate:** Do this task only if Task 0 `## Decision: Task 8 GO/NO-GO` says GO. If it says NO-GO, or the 2-week target has slipped, skip it entirely, release Tasks 0–7 and 9, and open a v1.1 issue linking the findings file. The README (Task 7) then says "OpenCode support: v1.1"; v1 ships complete without it. The success criterion for the plugin is conditional in the spec for exactly this reason.

**Files:**
- Create: `src/opencode/bridge.ts`, `src/opencode/plugin.ts`, `tests/fixtures/opencode-events.json` (written in Task 0 Step 7)
- Modify: `package.json` (add `exports["./opencode"]`; add the pinned plugin package as an optional peerDependency AND as a devDependency, both at the exact version from the findings file, so the load test works after a clean `npm ci`), `tsup.config.ts` (second entry `src/opencode/plugin.ts`), `README.md` and `tests/readme.test.ts` (replace "OpenCode support: v1.1" with install and config instructions for the plugin)
- Test: `tests/opencode-bridge.test.ts`, `tests/opencode-plugin.test.ts`

**Interfaces:**
- Consumes: only the CLI contract from outside the package: `agent-budget snapshot ...` (Task 1), `agent-budget forecast --agent opencode --line` (Task 6), `agent-budget forecast --agent opencode --json` (items carry `used` and `hardCap`, Task 3 `forecastView`). No imports from `src/core`. Event and field names come from the findings file (`## OpenCode plugin API`, `## OpenCode cost fields`); the signatures below use `OcUsage` as the plugin-independent shape the adapter normalizes to.
- Produces:
```ts
// src/opencode/bridge.ts  (no OpenCode imports; takes an injected runner so it is testable)
export type Run = (args: string[]) => Promise<{ code: number; stdout: string }>;
export interface OcUsage { sessionId: string; model: string | null; costUsd: number; inputTokens: number | null; outputTokens: number | null }
export function writeSnapshot(run: Run, u: OcUsage): Promise<void>;          // never rejects
export function budgetLine(run: Run): Promise<string>;                       // "" on any failure; cached 5 s
export function capBreach(run: Run): Promise<string | null>;                 // message only if `forecast --agent opencode --json` has an item with `hardCap != null && used >= hardCap` (items with a cap are present even when `forecast` is null)
// src/opencode/plugin.ts — default export is the plugin factory for the pinned API version; maps events → writeSnapshot, system-context hook → budgetLine, tool.execute.before → throw Error(capBreach message) ONLY when capBreach is non-null
```

- [ ] **Step 1: Write failing `tests/opencode-bridge.test.ts`** with a fake `Run`:
  - `writeSnapshot calls ["snapshot","--agent","opencode","--session","s1","--cost","0.42","--input-tokens","100","--output-tokens","50","--model","m"]`; null tokens are omitted from the args.
  - `writeSnapshot swallows a rejecting runner and a non-zero exit (never throws)`.
  - `budgetLine returns "" when run rejects, exits non-zero or prints nothing; a second call within 5 s does not call run again`.
  - `capBreach is null when hardCaps are unset (default: items have hardCap null), non-null when an item has used >= hardCap (including a session item with status insufficient-data and limit null); and null on a rejecting runner (fail-open)`.
- [ ] **Step 2: Write failing `tests/opencode-plugin.test.ts`** against the recorded `opencode-events.json`: `a cost-bearing event produces exactly one snapshot call with the cost from the verified field`. `the system hook appends the budget line to the system array` (exact hook shape per the findings). `tool.execute.before does not throw without a cap` and `throws once with the cap message when capBreach is non-null`. `the plugin module loads (import succeeds)`, which relies on the pinned package being a devDependency.
- [ ] **Step 3: Run to verify fail.** Run: `npx vitest run tests/opencode-bridge.test.ts tests/opencode-plugin.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement** `bridge.ts` (the default `Run` spawns `node <cli> <args>` with a 2 s timeout) and the thin `plugin.ts` adapter. Pin the exact plugin package version recorded in the findings file; do not use a range. Update `README.md` and `tests/readme.test.ts` as listed in Files.
- [ ] **Step 5: Run to verify pass.** Run: `npm test` — Expected: all PASS.
- [ ] **Step 6: Live check (manual, pending human; report, do not fake).** In OpenCode with the plugin installed, run a prompt and `agent-budget forecast --agent opencode --line`. Expected: a line with `session: $` appears.
- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "feat: OpenCode plugin (pinned plugin API) via the CLI contract"
```

---

### Task 9: Release and CI packaging

**Files:**
- Create: `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `.npmignore` (or the `files` allowlist in `package.json`), `CHANGELOG.md`
- Modify: `package.json` (`name`, `version 0.1.0`, `license: MIT`, `files: ["dist","README.md","LICENSE"]`, `repository`, `keywords`, `engines`, `prepublishOnly: npm run build && npm test`), `src/meta.ts` (`PKG_NAME`, `OUR_COMMAND_RE`), `README.md`, `tests/readme.test.ts`, `tests/demo.e2e.test.ts` (both read `PKG_NAME`; update any remaining literal), `docs/demo.md`, `scripts/demo.sh`
- Test: `tests/package.test.ts`

**Interfaces:**
- Consumes: everything. Produces: a publishable tarball.

- [ ] **Step 1: Check the name.** Run: `npm view <candidate> name`. `agent-budget` is currently taken by a `0.0.1 "Reserved"` placeholder, so pick a free name (or a scope such as `@<user>/agent-budget`) and update `PKG_NAME`, `package.json` `name`, the `bin` key, README/docs snippets, the two tests above and `OUR_COMMAND_RE` (keep the regex tolerant of the old working title `agent-budget`). The final name is a human decision (npm scope owner): if the human has not chosen one, leave a clearly marked `TODO(human): final package name` in `CHANGELOG.md` and keep `agent-budget`, do not guess. Record the decision in `CHANGELOG.md`. The name check and `npm publish --dry-run` are automatable; the real publish and `NPM_TOKEN` are human steps.
- [ ] **Step 2: Write failing `tests/package.test.ts`:** `npm pack --dry-run --json` lists `dist/cli.js`, `README.md`, `LICENSE` and nothing under `tests/`, `docs/`, `scripts/`, `src/`. `LICENSE` starts with `MIT License`. `package.json` has `engines.node` equal to `NODE_FLOOR` (Task 1 `meta.ts`, from the Task 0 findings), `bin` pointing at `dist/cli.js`, and `dist/cli.js`'s first line is `#!/usr/bin/env node`. `package.json.dependencies` has exactly `zod` and `@modelcontextprotocol/sdk` (no telemetry or network libraries). No network use: a test scans `src/` (not the bundle, which inlines zod and its `https://` schema URLs) and asserts no `fetch(` and no import of `node:http`, `node:https`, `node:net`, `node:dns`, `node:tls`, `node:dgram`.
- [ ] **Step 3: Run to verify fail.** Run: `npx vitest run tests/package.test.ts` — Expected: FAIL.
- [ ] **Step 4: Implement.** `ci.yml`: matrix Node 22 and 24 (ubuntu, macos), steps `npm ci`, `npm run typecheck`, `npm test`. `release.yml`: `permissions: { id-token: write, contents: read }`; on tag `v*`, `npm ci`, `npm test`, `npm publish --provenance --access public` using `NPM_TOKEN`; the CI matrix reads the Node floor from `NODE_FLOOR`.
- [ ] **Step 5: Run to verify pass, then dry-run publish.** Run (build first, `prepublishOnly` does): `npm test && npm publish --dry-run` — Expected: tests PASS, and the dry run lists the tarball with only the allowlisted files and no errors.
- [ ] **Step 6: Clean-install check.** Run: `npm pack && cd $(mktemp -d) && npm i -g --prefix . $OLDPWD/*.tgz && ./bin/agent-budget forecast --json` — Expected: `{"generatedAt":...,"agents":[]}`, exit 0.
- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "chore: release packaging, MIT license, CI"
```

---

## Self-Review

**1. Spec coverage.** §2.1 ledger → T1. §2.2 statusline + chaining/silent → T1, T4. §2.3 forecast → T2 (surfaced in T3, T5, T6). §2.4 hook inject/warn/block/fail-open/`onFailure` → T3. §2.5 MCP → T5. §2.6 OpenCode plugin → T0 (verify), T8 (cuttable). §2 Deferred → Global Constraints and README "Not in v1" (T7). §3 anti-goals → latency and fail-open tests (T1, T3, T4), no-network test (T9). §4 unverified items → T0; inherent limits → README test (T7); enforceable units → T3 `budget.ts`. §5 contract rule → `snapshot` (T1), `forecast --json` (T6), bridge uses CLI only (T8). §6 → T1, T3. §7 success criteria → T4 (2-minute install), T6, T3, T7. Resolved #1 → T1, T3, T5; #2 → T3; #3 → task order and T8 gate; #4 → T2, T3, T5; #5 → T4; #6 → T3 (`no hard cap set: blocking never happens`). §8 → tooling decisions and T9. §9 → T0 gate, T8 pinning. No gaps.

**2. Type consistency.** `Agent`, `Kind`, `Snapshot`, `Point` (T1) are reused unchanged in T2, T3, T5, T8. `Forecast`/`ForecastStatus` (T2) feed `BudgetItem` (T3) and `ForecastView` (T5). `Scope`/`Unit` (T3) feed T5. Config keys (`budgets.sessionUsd|dailyUsd`, `hardCaps.fiveHourPercent|sevenDayPercent|sessionUsd|dailyUsd`, `warnAtPercent`, `onFailure`) match in T3, T6, T7. `AGENT_BUDGET_DB|CONFIG|NOW` are defined in T1/T3 and reused. T8's `forecast --line|--json` matches T6, including the `used`/`hardCap` fields on `ForecastItemView` (T3 `core/views.ts`, so cutting T5 never breaks T6). `OUR_COMMAND_RE` (T1) is used in T4, T9. `runGuarded` (T1) is the single fail-open wrapper used by statusline, hook, snapshot, init/chain and mcp. `errors.log` lives in the data dir (T1). Inline fix: config loading was moved to T3 because the hook is its first consumer.

**3. Review Focus coverage.** (1) T1 statusline tests, T2 `windowPoints`/`forecastDollars`, T3 API-key tests. (2) T4 `settings.test` and `init.e2e`. (3) T4 `chain.test` and `init.e2e`. (4) T2, T3 `budget.test`. (5) T1 `concurrency.test`, T3 hook-while-writing e2e.

**Human / pending steps (reported, never faked):** real-session check of injection and MCP (spec §7), demo GIF (T7), OpenCode live check (T8 Step 6), real `npx` install timing and publish (T9), real-capture replacement of the synthetic fixtures and statusline cadence measurement (T0 `capture.sh`).

**4. Proportion.** The plan is roughly 3.5x the spec's word count, over the ~3x target. The excess is test names and assertions (the deliverable the format asks for) plus the Review Focus tests. The only body written out is the EWMA recurrence, which the signature and tests do not determine. If it must shrink, trim T1's Step 1 file list and T4's e2e list first.
