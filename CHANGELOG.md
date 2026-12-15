# Changelog

## 0.1.0 (unreleased)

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

### Package name (decision pending)

TODO(human): final package name (`agent-budget` is a reserved 0.0.1 placeholder on npm; `npm publish` will fail until a free name or @scope is chosen).

`npm view` on 2026-12-15 (the name is NOT decided; nothing was renamed, `agent-budget` is kept everywhere):

| Candidate | npm |
|---|---|
| `agent-budget` | **taken**: `0.0.1`, description "Reserved" |
| `agent-budget-cli` | free (404) |
| `agentbudget` | free (404) |
| `budget-for-agents` | free (404) |
| `agent-budget-ledger` | free (404) |

Free now is not reserved: re-check right before publishing. A scoped name (`@<you>/agent-budget`) avoids the squatting problem altogether; the `bin` key then stays `agent-budget` (`BIN_NAME` in `src/meta.ts` strips the scope). The exact rename checklist is in [CONTRIBUTING.md](CONTRIBUTING.md#renaming-the-package) and `tests/package.test.ts` fails on a half-done rename.

### Known issues / pending human

- TODO(human): repository URL: set package.json `repository.url` to the exact `https://github.com/<owner>/<repo>` of the PUBLIC repository the release tag is pushed to. **The release workflow cannot pass until this is set** (`npm publish --provenance` fails with E422 when `repository.url` is missing or differs from the repository in the OIDC attestation; provenance also needs a public repo), and it also needs the `NPM_TOKEN` secret and the final package name. `release.yml` has an early guard step that fails with this message. There is no remote yet, so `package.json` has no `repository` / `bugs` / `homepage` (do not invent a URL), and the README links to `docs/demo.md` and `CONTRIBUTING.md` will not resolve on the npm page until one exists. The demo needs a clone of the repo (the package ships only `dist`, README and LICENSE).
- TODO(human): publish. Set the `NPM_TOKEN` secret, choose the name (above), tag `v0.1.0`. Only `npm publish --dry-run` has been run.
- Bare `npx <pkg> init` refuses without `--yes` (deliberate deviation from the spec, documented in the README): hooks installed from the npx cache break when the cache is evicted; re-running `init` from a global install repairs them.
- `forecast` prints "No data yet" also when the only data is for expired windows (wording problem, not an empty ledger).
- Live-session checks pending (everything is tested with synthetic inputs only): `additionalContext` reaching the model, exit 2 blocking a prompt, the real statusline refresh cadence, the OpenCode cost sum matching OpenCode's own total, and the OpenCode plugin spawning `node` from inside OpenCode (Bun). Real-capture replacement of the synthetic fixtures (`scripts/spike/capture.sh`).
- Demo GIF not recorded (`docs/demo.md` is the script).
- Dev toolchain (tsup 9, vitest 5, TypeScript 7) needs Node >= 22.18 to build and test; the built package itself runs on Node >= 22.13 (smoke-tested on exactly 22.13 in CI).
