# Contributing

Thanks for helping. The aim is a small, honest, local-first tool: correct numbers, no surprises for the host agent, no telemetry.

## Setup and tests

Node >= 22.13.

```bash
npm install
npm test            # vitest; the global setup runs `npm run build` first so CLI tests use the real bundle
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
- **The OpenCode plugin (v1.1) uses only the CLI** (for example `agent-budget snapshot`). It must not import internal functions from this package.
- **The MCP server is a CLI entry (`agent-budget mcp`) that shares the core code in the same package.** It reads the same ledger and config as the hooks, and its contract is the schema.
- **Hot-path commands (`statusline`, `hook`, `snapshot`) must never throw to the host agent.** They catch, log to `errors.log` and fail open. Keep them fast and do not load heavy dependencies there (the MCP SDK is imported lazily).
- **Blocking stays opt-in**: only an explicit hard cap may block a prompt.
- **Docs must stay honest.** If you document behaviour you have not verified in a live session, label it as such (see "Status" in the README). `tests/readme.test.ts` checks that the README only uses real subcommands and that its config example validates against the real schema.

## Style

TypeScript, strict mode, small functions, a test with every change. The package name is a working name; take it from `src/meta.ts` (`PKG_NAME`) rather than hard-coding it in tests.

## Commits

Small, atomic commits with a conventional prefix (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`).
