import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_CONFIG, configPath, loadConfig } from '../src/core/config.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function cfgFile(content: string): { env: NodeJS.ProcessEnv; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agent-budget-cfg-'));
  dirs.push(dir);
  const path = join(dir, 'config.json');
  writeFileSync(path, content);
  return { env: { AGENT_BUDGET_CONFIG: path }, path };
}

describe('loadConfig', () => {
  it('missing file returns DEFAULT_CONFIG with error null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-budget-cfg-'));
    dirs.push(dir);
    const r = loadConfig({ AGENT_BUDGET_CONFIG: join(dir, 'nope.json') });
    expect(r.error).toBeNull();
    expect(r.config).toEqual(DEFAULT_CONFIG);
    expect(r.config.warnAtPercent).toBe(80);
    expect(r.config.onFailure).toBe('allow');
    expect(r.config.hardCaps).toEqual({});
    expect(r.config.budgets).toEqual({});
  });

  it('valid file merges over defaults', () => {
    const { env } = cfgFile(JSON.stringify({ warnAtPercent: 70, budgets: { sessionUsd: 5 }, hardCaps: { fiveHourPercent: 95 } }));
    const r = loadConfig(env);
    expect(r.error).toBeNull();
    expect(r.config).toEqual({
      version: 1, onFailure: 'allow', warnAtPercent: 70, budgets: { sessionUsd: 5 }, hardCaps: { fiveHourPercent: 95 },
    });
  });

  it('invalid JSON returns defaults, a non-null error and NO hard caps', () => {
    const { env } = cfgFile('{ "hardCaps": { "fiveHourPercent": 90 ');
    const r = loadConfig(env);
    expect(r.error).toEqual(expect.any(String));
    expect(r.config).toEqual(DEFAULT_CONFIG);
    expect(r.config.hardCaps).toEqual({});
  });

  it('unknown key (typo "hardcaps") is an error and falls back to defaults', () => {
    const { env } = cfgFile(JSON.stringify({ hardcaps: { fiveHourPercent: 90 }, warnAtPercent: 50 }));
    const r = loadConfig(env);
    expect(r.error).toContain('hardcaps');
    expect(r.config).toEqual(DEFAULT_CONFIG);
  });

  it('unknown key nested in hardCaps / budgets is an error', () => {
    expect(loadConfig(cfgFile(JSON.stringify({ hardCaps: { fiveHourPct: 90 } })).env).error).not.toBeNull();
    expect(loadConfig(cfgFile(JSON.stringify({ budgets: { weeklyUsd: 90 } })).env).error).not.toBeNull();
  });

  it.each([
    ['negative hard cap', { hardCaps: { sessionUsd: -1 } }],
    ['negative budget', { budgets: { dailyUsd: -5 } }],
    ['zero budget (division by zero)', { budgets: { sessionUsd: 0 } }],
    ['zero hard cap (would always block)', { hardCaps: { sessionUsd: 0 } }],
    ['warnAtPercent 0', { warnAtPercent: 0 }],
    ['warnAtPercent 101', { warnAtPercent: 101 }],
    ['percent cap above 100', { hardCaps: { fiveHourPercent: 101 } }],
    ['bad onFailure', { onFailure: 'explode' }],
    ['wrong version', { version: 2 }],
    ['non-object root', [1, 2]],
  ])('%s is rejected', (_n, body) => {
    const r = loadConfig(cfgFile(JSON.stringify(body)).env);
    expect(r.error).not.toBeNull();
    expect(r.config).toEqual(DEFAULT_CONFIG);
  });

  it('returns a fresh object each call (callers cannot corrupt the defaults)', () => {
    const a = loadConfig({ AGENT_BUDGET_CONFIG: '/nonexistent/x.json' }).config;
    a.hardCaps.sessionUsd = 1;
    expect(DEFAULT_CONFIG.hardCaps).toEqual({});
    expect(loadConfig({ AGENT_BUDGET_CONFIG: '/nonexistent/x.json' }).config.hardCaps).toEqual({});
  });

  it('a directory in place of the file is an error, not a throw', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agent-budget-cfg-'));
    dirs.push(dir);
    const r = loadConfig({ AGENT_BUDGET_CONFIG: dir });
    expect(r.error).not.toBeNull();
    expect(r.config).toEqual(DEFAULT_CONFIG);
  });
});

describe('configPath', () => {
  it('AGENT_BUDGET_CONFIG wins over XDG_CONFIG_HOME', () => {
    expect(configPath({ AGENT_BUDGET_CONFIG: '/a/b.json', XDG_CONFIG_HOME: '/xdg' })).toBe('/a/b.json');
  });
  it('XDG_CONFIG_HOME then HOME fallback', () => {
    expect(configPath({ XDG_CONFIG_HOME: '/xdg' })).toBe('/xdg/agent-budget/config.json');
    expect(configPath({ HOME: '/home/u' })).toBe('/home/u/.config/agent-budget/config.json');
  });
});
