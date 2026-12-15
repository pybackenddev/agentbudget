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

The package is `@pybackenddev/agentbudget` and the command is `agentbudget` (decision and history in `CHANGELOG.md`). Two constants in `src/meta.ts` keep these apart:

- `PKG_NAME` is the **package identity** (`@pybackenddev/agentbudget`): use it only in package specs, meaning `npm i -g` hints, `npx -y <pkg>` and MCP / OpenCode config snippets, the `exports` specifier (`<pkg>/opencode`) and `package.json` `name`.
- `BIN_NAME` is the **command** (`PKG_NAME` without its scope): the `bin` key, the `[agentbudget]` hook-line prefix, usage and error text, the MCP server name, the OpenCode plugin `id`.

`OUR_COMMAND_RE` is built from both (plus `LEGACY_NAME`, the old `agent-budget`): it must keep recognising a global install under `.../node_modules/<PKG_NAME>/dist/cli.js`, the `_npx` cache form, dev checkouts and legacy installs, but not another scope's package. A rename must touch exactly:

1. `src/meta.ts`: `PKG_NAME` (`BIN_NAME` follows it unless you want a different command; then change the derivation).
2. `package.json`: `name` (= `PKG_NAME`), the `bin` key (= `BIN_NAME`), `publishConfig.access` (`public` for a scoped name); and the root `name` entries in `package-lock.json`.
3. `README.md` and `docs/demo.md`: `npm i -g` and `npx` snippets use `PKG_NAME`; commands users type use `BIN_NAME` (`tests/readme.test.ts` builds its expected strings from the constants).
4. `scripts/demo.sh` and `scripts/smoke.sh` banner/comments, `LICENSE` copyright line if wanted.
5. The user-facing strings in `src/` (usage text, `init` messages and the line prefix in `src/core/format.ts` are derived from the constants; `src/opencode/*` may not import `src/meta`, so edit the literals in `src/opencode/bridge.ts` and `plugin.ts` by hand: `tests/opencode-plugin.test.ts` pins them to `BIN_NAME`). Grep for the old name to catch the rest. Data paths (`agent-budget/ledger.db`, `config.json`) should stay, or existing users lose their ledger.
6. `.github/workflows/*`: only the header comment of `release.yml` mentions the name; re-check.

`tests/package.test.ts` fails if `package.json` `name`/`bin`/`version` disagree with `src/meta.ts`, if `OUR_COMMAND_RE` rejects a command built from the new name (otherwise `init` refuses to install), or if the workflows drift from `NODE_FLOOR`.

## Releasing

Bump the version in `package.json`, `package-lock.json` (root) and `PKG_VERSION` in `src/meta.ts` (a test fails if they differ), add a `## <version>` entry at the top of `CHANGELOG.md`, tag `v<version>`; the release workflow refuses a tag that does not match `package.json`. `engines.node` must equal `NODE_FLOOR` in `src/meta.ts`; CI reads the floor from `package.json`.

Publishing uses npm Trusted Publishing (OIDC), so there is no token to create or rotate: the trusted publisher is configured on npm (owner `pybackenddev`, repository `agentbudget`, workflow `release.yml`), and the first OIDC release is 0.1.1. A newly added config must complete a publish within 2 days. The release job needs npm >= 11.5.1 and node >= 22.14 and checks it before publishing.

## Style

TypeScript, strict mode, small functions, a test with every change. Take the package name from `src/meta.ts` (`PKG_NAME`) rather than hard-coding it in tests.

## Commits

Small, atomic commits with a conventional prefix (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).
