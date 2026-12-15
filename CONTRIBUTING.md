# Contributing

Thanks for helping. The aim is a small, honest, local-first tool: correct numbers, no surprises for the host agent, no telemetry.

## Setup and tests

Node >= 22.13 to run the package. The dev toolchain (tsup 9, vitest 5, TypeScript 7) needs Node >= 22.18 to build and test.

```bash
npm install
npm test            # vitest; the global setup runs `npm run build` first so CLI tests use the real bundle
npm run test:perf  # hook latency measurement (tests/perf), run alone; not part of npm test
npm run typecheck
npm run build
```

Run one file with `npx vitest run tests/forecast.test.ts`. Tests must not touch the network or your real home directory: CLI tests spawn `node dist/cli.js` with a temporary `HOME` and `AGENT_BUDGET_DB`, `AGENT_BUDGET_CONFIG` and `AGENT_BUDGET_NOW` (a simulated clock, epoch seconds) pointing at temp paths. Use `runCli`, `fakeIo`, `tmpDb`, `seedPlan` and `seedCost` from `tests/helpers.ts`.

## Adding a fixture

Fixtures live in `tests/fixtures/` and are listed, with a label, source and date, in `tests/fixtures/README.md`.

1. Label it honestly: `synthetic - from docs`, `synthetic - derived`, or a real capture.
2. Never commit real session ids, paths, prompts or costs. Redact captures first; `scripts/spike/capture.sh` documents the capture procedure.
3. Add a row to the table in `tests/fixtures/README.md`, then load it with `loadFixture('name.json')`.
4. Tests must keep passing against either a synthetic or a real fixture.

## The contract rule

- **The SQLite schema and the CLI commands are the stable contract**: `statusline`, `hook`, `forecast`, `init`, `snapshot`, `mcp`, `config`. Schema changes go through a versioned migration (`src/core/migrations.ts`); never edit an existing migration.
- **The OpenCode plugin (v1.1) uses only the CLI** (for example `agentbudget snapshot`). It must not import internal functions from this package.
- **The MCP server is a CLI entry (`agentbudget mcp`) that shares the core code in the same package.** It reads the same ledger and config as the hooks, and its contract is the schema.
- **Hot-path commands (`statusline`, `hook`, `snapshot`) must never throw to the host agent.** They catch, log to `errors.log` and fail open. Keep them fast and do not load heavy dependencies there (the MCP SDK is imported lazily).
- **Blocking stays opt-in**: only an explicit hard cap may block a prompt.
- **Docs must stay honest.** If you document behaviour you have not verified in a live session, label it as such (see "Status" in the README). `tests/readme.test.ts` checks that the README only uses real subcommands and that its config example validates against the real schema.

## Renaming the package

The current name is `agentbudget` (decision recorded in `CHANGELOG.md`). `PKG_NAME` in `src/meta.ts` is the single source; `BIN_NAME` (the command, `PKG_NAME` without a scope) and `OUR_COMMAND_RE` derive from it, and the previous name `agent-budget` (`LEGACY_NAME`) stays recognised so installs made under it keep working. A rename must touch exactly:

1. `src/meta.ts`: `PKG_NAME` (and nothing else if the command name follows it).
2. `package.json`: `name` and the `bin` key (must equal `PKG_NAME` / `BIN_NAME`).
3. `README.md` and `docs/demo.md`: command, `npx` and `npm i -g` snippets, the MCP and OpenCode config examples (`tests/readme.test.ts` builds its expected strings from `PKG_NAME`).
4. `scripts/demo.sh` and `scripts/smoke.sh` banner/comments, `LICENSE` copyright line if wanted.
5. The user-facing strings in `src/` (usage text, `init` messages and the line prefix in `src/core/format.ts` are derived from `BIN_NAME`; `src/opencode/*` may not import `src/meta`, so edit the literal name in `src/opencode/bridge.ts` and `plugin.ts` by hand). Grep for the old name to catch the rest. Data paths (`agent-budget/ledger.db`, `config.json`) should stay, or existing users lose their ledger.
6. `.github/workflows/*`: nothing hard-codes the name today; re-check.

`tests/package.test.ts` fails if `package.json` `name`/`bin`/`version` disagree with `src/meta.ts`, if `OUR_COMMAND_RE` rejects a command built from the new name (otherwise `init` refuses to install), or if the workflows drift from `NODE_FLOOR`.

## Releasing

Bump the version in BOTH `package.json` and `PKG_VERSION` in `src/meta.ts` (a test fails if they differ), update `CHANGELOG.md`, tag `v<version>`; the release workflow refuses a tag that does not match `package.json`. `engines.node` must equal `NODE_FLOOR` in `src/meta.ts`; CI reads the floor from `package.json`.

## Style

TypeScript, strict mode, small functions, a test with every change. Take the package name from `src/meta.ts` (`PKG_NAME`) rather than hard-coding it in tests.

## Commits

Small, atomic commits with a conventional prefix (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).
