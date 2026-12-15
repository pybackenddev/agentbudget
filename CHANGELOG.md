# Changelog

## 0.1.1

Release workflow now publishes with npm Trusted Publishing (OIDC); no stored token. No functional changes to the CLI.

### Known issues / pending human

- The OIDC publish itself is validated only once the first 0.1.1 release run succeeds. The trusted publisher is configured on npm (owner `pybackenddev`, repository `agentbudget`, workflow `release.yml`) and shows "Pending validation" until a publish completes; that must happen within 2 days of adding the config. 0.1.0 was published once with a token and cannot be republished, so 0.1.1 is the first OIDC release.

## 0.1.0

First release. Budget awareness for coding agents: a local ledger, a burn-rate forecast, and a one-line "how much is left" that the agent can see.

### Features

- **Ledger:** one local SQLite file (versioned migrations, WAL, concurrent-writer safe). No server, no telemetry, no network.
- **`statusline`:** records a snapshot (5-hour %, 7-day %, session cost) on every Claude Code statusline refresh. Compact line, `--silent` collector, or `--chain` to keep an existing statusline.
- **`hook`:** `UserPromptSubmit` hook that injects the budget line through `additionalContext`, with a `WARNING:` prefix past `warnAtPercent`. Fails open. Blocks only on an explicit hard cap (off by default).
- **`forecast`:** burn rate and time-to-limit per agent (`--agent`, `--json`, `--line`); reports `insufficient-data` / `stale` instead of inventing a number.
- **`init` / `uninstall`:** timestamped backup, `--dry-run`, idempotent, chains and restores an existing statusline.
- **MCP server (`mcp`):** read-only `get_remaining_budget` and `get_forecast`.
- **`snapshot` + OpenCode plugin (`<pkg>/opencode`):** a thin adapter over the CLI contract that records OpenCode cost into the shared ledger and injects the same line. Pinned to `@opencode/plugin@2.5.1` (optional peer).
- **`config path|show`:** strict, validated JSON config (budgets, hard caps, `onFailure`).
- **Release plumbing:** MIT license, `files` allowlist (dist, README, LICENSE), `prepublishOnly` (build + test), CI on Node 22.x and 24 (ubuntu, macOS) plus a smoke test of the built CLI on the exact `engines` floor (Node 22.13), and a tag-triggered release workflow with npm provenance.

### Package name

The package is **`@pybackenddev/agentbudget`**. The command stays `agentbudget` (the `bin` key, the `[agentbudget]` hook-line prefix, usage text); the scope is the package identity only (`npm i -g @pybackenddev/agentbudget`, `npx -y @pybackenddev/agentbudget mcp`, OpenCode plugin entry `@pybackenddev/agentbudget/opencode`). `package.json` sets `publishConfig.access` to `public` because scoped packages default to restricted.

- Why scoped: npm rejected both unscoped names. `agent-budget` is a reserved `0.0.1` placeholder, and publishing `agentbudget` failed with `403 Package name too similar to existing package agent-budget`. npm itself suggested `@pybackenddev/agentbudget`.
- `OUR_COMMAND_RE` accepts the scoped install layouts (`.../node_modules/@pybackenddev/agentbudget/dist/cli.js` for a global install, the same under `_npx/<hash>/` for the npx cache), dev checkouts (`.../agentbudget/dist/cli.js`) and the earlier names. A directory under another scope (`@someoneelse/agentbudget`) is NOT ours.
- Installs written under the working title `agent-budget` or the unscoped `agentbudget` are still recognised by `init`/`uninstall`, so no one has to reinstall to uninstall cleanly.
- The context line prefix is `[agentbudget]` (it follows the command name). Data paths are unchanged (`agent-budget/ledger.db`, `config.json`, `install.json`, `*.agent-budget-bak-*`), so existing ledgers and backups keep working.
- History: the candidates checked on 2026-12-15 were `agent-budget` (taken, `0.0.1` "Reserved"), `agent-budget-cli`, `agentbudget` (looked free, then rejected as too similar at publish time), `budget-for-agents` and `agent-budget-ledger`.
- The rename checklist is in [CONTRIBUTING.md](CONTRIBUTING.md#renaming-the-package) and `tests/package.test.ts` fails on a half-done rename.

### Known issues / pending human

- Repository: `package.json` sets `repository.url` (`git+https://github.com/pybackenddev/agentbudget.git`), `homepage` and `bugs` to https://github.com/pybackenddev/agentbudget, so the README links to `docs/demo.md` and `CONTRIBUTING.md` resolve on the npm page. Publishing needs the repository to be public and the release tag pushed to this exact repository: `npm publish --provenance` fails with E422 when `repository.url` differs from the repository in the OIDC attestation, and provenance needs a public repo. `release.yml` keeps an early guard step that fails when `repository.url` is missing. The demo needs a clone of the repo (the package ships only `dist`, README and LICENSE).
- Published to npm as `@pybackenddev/agentbudget@0.1.0` with a token; from 0.1.1 the release workflow uses npm Trusted Publishing (OIDC), configured on npm.
- Bare `npx <pkg> init` refuses without `--yes` (deliberate deviation from the spec, documented in the README): hooks installed from the npx cache break when the cache is evicted; re-running `init` from a global install repairs them.
- `forecast` prints "No data yet" also when the only data is for expired windows (wording problem, not an empty ledger).
- Live-session checks pending (everything is tested with synthetic inputs only): `additionalContext` reaching the model, exit 2 blocking a prompt, the real statusline refresh cadence, the OpenCode cost sum matching OpenCode's own total, and the OpenCode plugin spawning `node` from inside OpenCode (Bun). Real-capture replacement of the synthetic fixtures (`scripts/spike/capture.sh`).
- Demo GIF not recorded (`docs/demo.md` is the script).
- Dev toolchain (tsup 9, vitest 5, TypeScript 7) needs Node >= 22.18 to build and test; the built package itself runs on Node >= 22.13 (smoke-tested on exactly 22.13 in CI).
