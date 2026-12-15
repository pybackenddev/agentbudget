import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from '../src/core/config.js';
import { BIN_NAME, PKG_NAME } from '../src/meta.js';
import { Host } from '@opencode/plugin/host';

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
    `${BIN_NAME} uninstall`,
    '@opencode/plugin@2.5.1',
    `${PKG_NAME}/opencode`,
    'not been run inside a real OpenCode',
    'session.usage.recorded',
    'The cost sum is unverified',
    'greater than 0, up to 100',
    'needs a clone of the repository',
    'cache is evicted',
    'from a global install repairs them',
  ])('contains %j', (s) => {
    expect(README).toContain(s);
  });

  it('documents both empty forecast messages and no longer calls the expired-data wording a known problem', () => {
    expect(README).toContain('No data yet. Run init, then use Claude Code for a few minutes.');
    expect(README).toContain('No active plan windows or sessions (last data <age> ago).');
    expect(README).not.toMatch(/known wording problem/);
  });

  it('does not describe the percent hard caps with the inaccurate "0-100" range', () => {
    expect(README).not.toMatch(/\(0-100/);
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
    const re = new RegExp(`(?<![\\w/.@-])${BIN_NAME}[ \\t]+([a-z][\\w-]*)`, 'g');
    const seen: string[] = [];
    for (const f of fences(README)) for (const m of f.body.matchAll(re)) seen.push(m[1]!);
    expect(seen.length).toBeGreaterThan(5);
    for (const sub of seen) expect(COMMANDS, `unknown subcommand in README: ${BIN_NAME} ${sub}`).toContain(sub);
  });

  it('the MCP snippet is valid JSON and uses the package name', () => {
    const f = fences(README).find((x) => x.lang === 'json' && x.body.includes('mcpServers'));
    expect(f, 'no mcpServers fence').toBeDefined();
    expect(JSON.parse(f!.body)).toEqual({ mcpServers: { [BIN_NAME]: { command: 'npx', args: ['-y', PKG_NAME, 'mcp'] } } });
  });

  it('the config example validates against the real strict schema and covers every key', () => {
    const f = fences(section(README, 'Configuration')).find((x) => x.lang === 'json');
    expect(f, 'no json fence in Configuration').toBeDefined();
    const example = JSON.parse(f!.body) as Record<string, unknown>;
    const dir = mkdtempSync(join(tmpdir(), 'agentbudget-readme-'));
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

  it('the OpenCode section names the pinned peer version that package.json pins exactly, and is honest', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;
    const v = pkg.peerDependencies!['@opencode/plugin']!;
    expect(v).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.devDependencies!['@opencode/plugin']).toBe(v);
    const s = section(README, 'OpenCode');
    expect(s).toContain(`@opencode/plugin@${v}`);
    expect(s).toContain(`${BIN_NAME} forecast --agent opencode`);
    for (const k of ['pending a human', 'restarts from 0', 'OFF by default', 'AGENT_BUDGET_NODE', 'on Bun', 'Parallel OpenCode sessions', '--session', 'v1.1', '15 seconds']) expect(s, k).toContain(k);
    expect(README).not.toContain('OpenCode support: v1.1');
  });

  it('the OpenCode config snippets are valid JSON and use the package name', () => {
    const js = fences(section(README, 'OpenCode')).filter((x) => x.lang === 'json').map((x) => JSON.parse(x.body) as Record<string, any>);
    expect(js[0]).toEqual({ plugins: [`${PKG_NAME}/opencode`] });
    expect(js[1]).toEqual({ mcp: { [BIN_NAME]: { type: 'local', command: ['npx', '-y', PKG_NAME, 'mcp'] } } });
  });

  it('the documented plugin entry resolves through the OpenCode host to the built plugin (exports["./opencode"])', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentbudget-host-'));
    try {
      mkdirSync(dirname(join(dir, 'node_modules', PKG_NAME)), { recursive: true }); // creates the @scope dir
      symlinkSync(ROOT, join(dir, 'node_modules', PKG_NAME), 'dir');
      expect(Host.resolve({ directory: dir, name: `${PKG_NAME}/opencode` }).server).toBe(pathToFileURL(join(ROOT, 'dist', 'plugin.js')).href);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
