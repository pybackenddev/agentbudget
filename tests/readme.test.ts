import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { loadConfig } from '../src/core/config.js';
import { PKG_NAME } from '../src/meta.js';

const ROOT = resolve(import.meta.dirname, '..');
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');
const COMMANDS = ['init', 'uninstall', 'statusline', 'hook', 'forecast', 'mcp', 'snapshot', 'config'];

/** Fenced code blocks as {lang, body}. */
function fences(md: string): Array<{ lang: string; body: string }> {
  return [...md.matchAll(/^```(\w*)\n([\s\S]*?)^```/gm)].map((m) => ({ lang: m[1]!, body: m[2]! }));
}

/** The text of one `## heading` section (up to the next `## `). */
function section(md: string, heading: string): string {
  const start = md.indexOf(`\n## ${heading}`);
  if (start < 0) throw new Error(`README has no "## ${heading}" section`);
  const rest = md.slice(start + 1);
  const next = rest.indexOf('\n## ', 3);
  return next < 0 ? rest : rest.slice(0, next);
}

describe('README content', () => {
  it.each([
    `npx ${PKG_NAME} init`,
    'shared ledger + shared MCP tool, not a unified plan limit',
    '## Limitations',
    "can't interrupt a turn in flight",
    'list-price estimate',
    'server-side and opaque',
    'disable hooks',
    'own history',
    'cleanupPeriodDays',
    'MIT',
    'no telemetry',
    'Blocking is OFF by default',
    'API-key',
    '## Uninstall',
    `${PKG_NAME} uninstall`,
    'OpenCode support: v1.1',
  ])('contains %j', (s) => {
    expect(README).toContain(s);
  });

  it('has a "Not in v1" list naming transcript parsing, OAuth poller and per-repo budgets', () => {
    const s = section(README, 'Not in v1').toLowerCase();
    for (const k of ['transcript parsing', 'oauth', 'per-repo budgets']) expect(s).toContain(k);
  });

  it('documents install safety, forecast flags, MCP tools and freshness', () => {
    for (const k of [
      '--dry-run', '.agent-budget-bak-', 'Idempotent', 'install.json', '--chain',
      '--agent', '--json', '--line', 'config path', 'config show',
      'get_remaining_budget', 'get_forecast', 'asOf', 'generatedAt',
    ]) expect(README, k).toContain(k);
  });

  it('is honest about what has not been verified live, and about the pending demo GIF', () => {
    const s = section(README, 'Status').toLowerCase();
    for (const k of ['not been verified', 'additionalcontext', 'exit 2', 'cadence', 'opencode', 'demo gif']) expect(s, k).toContain(k);
  });

  it('only uses real subcommands in code fences (stops docs/CLI drift)', () => {
    const re = new RegExp(`(?<![\\w/.-])${PKG_NAME}[ \\t]+([a-z][\\w-]*)`, 'g');
    const seen: string[] = [];
    for (const f of fences(README)) for (const m of f.body.matchAll(re)) seen.push(m[1]!);
    expect(seen.length).toBeGreaterThan(5);
    for (const sub of seen) expect(COMMANDS, `unknown subcommand in README: ${PKG_NAME} ${sub}`).toContain(sub);
  });

  it('the MCP snippet is valid JSON and uses the package name', () => {
    const f = fences(README).find((x) => x.lang === 'json' && x.body.includes('mcpServers'));
    expect(f, 'no mcpServers fence').toBeDefined();
    expect(JSON.parse(f!.body)).toEqual({ mcpServers: { [PKG_NAME]: { command: 'npx', args: ['-y', PKG_NAME, 'mcp'] } } });
  });

  it('the config example validates against the real strict schema and covers every key', () => {
    const f = fences(section(README, 'Configuration')).find((x) => x.lang === 'json');
    expect(f, 'no json fence in Configuration').toBeDefined();
    const example = JSON.parse(f!.body) as Record<string, unknown>;
    const dir = mkdtempSync(join(tmpdir(), 'agent-budget-readme-'));
    try {
      const file = join(dir, 'config.json');
      writeFileSync(file, f!.body);
      const { config, error } = loadConfig({ AGENT_BUDGET_CONFIG: file });
      expect(error).toBeNull();
      expect(config).toEqual(example);
      expect(config.budgets).toEqual({ sessionUsd: expect.any(Number), dailyUsd: expect.any(Number) });
      expect(Object.keys(config.hardCaps).sort()).toEqual(['dailyUsd', 'fiveHourPercent', 'sessionUsd', 'sevenDayPercent']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
