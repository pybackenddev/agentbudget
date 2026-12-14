import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { DEFAULT_CONFIG, loadConfig } from '../src/core/config.js';
import { fakeIo, runCli } from './helpers.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function setup(content?: string): { env: NodeJS.ProcessEnv; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agent-budget-cc-'));
  dirs.push(dir);
  const path = join(dir, 'config.json');
  if (content !== undefined) writeFileSync(path, content);
  return { env: { AGENT_BUDGET_CONFIG: path, AGENT_BUDGET_DB: join(dir, 'ledger.db'), HOME: dir }, path };
}

async function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string; err: string }> {
  const io = fakeIo('', env);
  const code = await main(['config', ...args], io);
  return { code, out: io.out, err: io.err };
}

describe('config path', () => {
  it('prints the AGENT_BUDGET_CONFIG value', async () => {
    const s = setup();
    expect(await run(['path'], s.env)).toEqual({ code: 0, out: s.path + '\n', err: '' });
  });
});

describe('config show', () => {
  it('with no file prints the defaults including "warnAtPercent": 80', async () => {
    const s = setup();
    const r = await run(['show'], s.env);
    expect(r.code).toBe(0);
    expect(r.out).toContain('"warnAtPercent": 80');
    expect(JSON.parse(r.out)).toEqual(DEFAULT_CONFIG);
    expect(r.err).toBe('');
  });

  it('with a broken file prints defaults on stdout and the error on stderr, exit 0', async () => {
    const s = setup('{ "hardCaps": { "fiveHourPercent": 0 } }');
    const r = await run(['show'], s.env);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual(DEFAULT_CONFIG);
    expect(r.err).toContain(s.path);
  });

  it('with a valid file prints the effective config', async () => {
    const s = setup('{"version":1,"budgets":{"sessionUsd":5,"dailyUsd":10},"hardCaps":{"fiveHourPercent":95}}');
    const r = await run(['show'], s.env);
    expect(r.err).toBe('');
    expect(JSON.parse(r.out)).toEqual({ ...DEFAULT_CONFIG, budgets: { sessionUsd: 5, dailyUsd: 10 }, hardCaps: { fiveHourPercent: 95 } });
  });

  it('the example config round-trips through loadConfig', () => {
    const s = setup('{"version":1,"budgets":{"sessionUsd":5,"dailyUsd":10},"hardCaps":{"fiveHourPercent":95}}');
    const { config, error } = loadConfig(s.env);
    expect(error).toBeNull();
    expect(config.budgets).toEqual({ sessionUsd: 5, dailyUsd: 10 });
    expect(config.hardCaps).toEqual({ fiveHourPercent: 95 });
    expect(config.warnAtPercent).toBe(80);
  });
});

describe('config usage', () => {
  it.each([[[]], [['bogus']], [['path', 'x']], [['show', '--x']]])('%j exits 2 with usage on stderr', async (args) => {
    const r = await run(args, setup().env);
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toContain('usage: agent-budget config');
  });

  it('built CLI: path prints with clean stderr', async () => {
    const s = setup();
    const r = await runCli(['config', 'path'], { env: s.env });
    expect(r).toMatchObject({ code: 0, stdout: s.path + '\n', stderr: '' });
  });
});
