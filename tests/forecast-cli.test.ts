import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MIN_SAMPLES, MIN_SPAN_SEC } from '../src/core/forecast.js';
import { openLedger } from '../src/core/ledger.js';
import type { Agent } from '../src/core/types.js';
import { main } from '../src/cli.js';
import { fakeIo, runCli, seedCost, seedPlan } from './helpers.js';

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

interface Setup { env: NodeJS.ProcessEnv; db: string; dir: string }
function setup(now: string | number = '1200', config?: unknown): Setup {
  const dir = mkdtempSync(join(tmpdir(), 'agent-budget-fc-'));
  dirs.push(dir);
  const env: NodeJS.ProcessEnv = {
    AGENT_BUDGET_DB: join(dir, 'ledger.db'),
    AGENT_BUDGET_CONFIG: join(dir, 'config.json'),
    AGENT_BUDGET_NOW: String(now),
    HOME: dir,
  };
  if (config !== undefined) writeFileSync(env.AGENT_BUDGET_CONFIG!, JSON.stringify(config));
  return { env, db: env.AGENT_BUDGET_DB!, dir };
}

function seed(s: Setup, pcts: Array<[ts: number, pct: number]> = [[0, 10], [600, 20], [1200, 30]], agent: Agent = 'claude-code'): void {
  const l = openLedger(s.db);
  try {
    for (const [ts, pct] of pcts) seedPlan(l, ts, { five: [pct, 8400] }, agent);
  } finally {
    l.close();
  }
}

async function run(args: string[], s: Setup): Promise<{ code: number; out: string; err: string }> {
  const io = fakeIo('', s.env);
  const code = await main(['forecast', ...args], io);
  return { code, out: io.out, err: io.err };
}

describe('forecast --json', () => {
  it('emits the stable forecast item for a five_hour window', async () => {
    const s = setup();
    seed(s);
    const r = await run(['--json'], s);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.out);
    expect(parsed.generatedAt).toBe(1200);
    expect(parsed.agents[0].agent).toBe('claude-code');
    expect(parsed.agents[0].asOf).toBe(1200);
    expect(parsed.agents[0].forecasts[0]).toEqual({
      scope: 'five_hour', unit: 'percent', status: 'ok', used: 30, current: 30, limit: 100, hardCap: null,
      burnPerHour: 60, secondsToLimit: 4200, hitsBeforeReset: true,
    });
  });

  it('a session hard cap without a session budget is present as insufficient-data with limit null', async () => {
    const s = setup('1200', { version: 1, hardCaps: { sessionUsd: 7 } });
    const l = openLedger(s.db);
    seedCost(l, 1100, 'sess-1', 1.5);
    l.close();
    const r = await run(['--json'], s);
    const f = JSON.parse(r.out).agents[0].forecasts[0];
    expect(f).toMatchObject({ scope: 'session', unit: 'usd', status: 'insufficient-data', limit: null, hardCap: 7, used: 1.5 });
  });

  it('empty ledger prints agents: [] (and treats AGENT_BUDGET_NOW="0" as set)', async () => {
    const s = setup('0');
    const r = await run(['--json'], s);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('{"generatedAt":0,"agents":[]}');
  });

  it('--agent filters to one agent', async () => {
    const s = setup();
    seed(s);
    seed(s, [[0, 5], [600, 6], [1200, 7]], 'opencode');
    const r = await run(['--json', '--agent', 'claude-code'], s);
    expect(JSON.parse(r.out).agents.map((a: { agent: string }) => a.agent)).toEqual(['claude-code']);
    const r2 = await run(['--json', '--agent=opencode'], s);
    expect(JSON.parse(r2.out).agents.map((a: { agent: string }) => a.agent)).toEqual(['opencode']);
  });
});

describe('forecast table', () => {
  it('default table has headers, agent, scope, per-unit values and the time to limit', async () => {
    const s = setup();
    seed(s);
    const r = await run([], s);
    expect(r.code).toBe(0);
    expect(r.out).toContain('AGENT');
    expect(r.out).toContain('FORECAST');
    expect(r.out).toContain('claude-code');
    expect(r.out).toContain('five_hour');
    expect(r.out).toContain('30%');
    expect(r.out).toContain('1h10m');
    expect(r.out).not.toMatch(/NaN|Infinity|undefined|null/);
  });

  it('labels dollars vs percent per agent and never prints a combined total', async () => {
    const s = setup('1200', { version: 1, budgets: { sessionUsd: 5 } });
    seed(s);
    const l = openLedger(s.db);
    seedCost(l, 1100, 'sess-1', 1.5, 'opencode');
    l.close();
    const r = await run([], s);
    expect(r.out).toContain('$1.50');
    expect(r.out).toContain('$5.00');
    expect(r.out).toContain('opencode');
    expect(r.out.toLowerCase()).not.toContain('total');
  });

  it('shows data freshness so a stale table is not mistaken for current', async () => {
    const s = setup('1200');
    seed(s);
    const fresh = await run([], s);
    expect(fresh.out).toContain('claude-code: data as of <1m ago');
    const old = setup('1500');
    seed(old);
    expect((await run([], old)).out).toContain('claude-code: data as of 5m ago');
  });

  it('prints the empty-ledger message and exits 0', async () => {
    const s = setup();
    const r = await run([], s);
    expect(r.code).toBe(0);
    expect(r.out).toContain('No data yet. Run init, then use Claude Code for a few minutes.');
  });

  it('data that has merely expired is NOT reported as "No data yet"; it says how old the last data is', async () => {
    const s = setup('100000'); // `now` is long after the window reset and past the 6 h session staleness
    seed(s, [[0, 10], [600, 20]]);
    const r = await run([], s);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain('No data yet');
    expect(r.out).toMatch(/^No active plan windows or sessions \(last data \d+[dhm]\w* ago\)\.$/m);
  });

  it('fewer than MIN_SAMPLES snapshots prints the insufficient-data text built from the constants', async () => {
    const s = setup();
    seed(s, [[0, 10], [600, 20]]);
    const r = await run([], s);
    expect(r.out).toContain(`insufficient-data (need ${MIN_SAMPLES} samples over ${MIN_SPAN_SEC / 60} min)`);
  });

  it('a stale series is labelled stale and prints no negative or non-finite time', async () => {
    const s = setup('5000');
    seed(s);
    const r = await run([], s);
    expect(r.out).toContain('stale');
    expect(r.out).not.toMatch(/NaN|Infinity|-\d+[hm]/);
  });

  it('a budget-less dollar row says no budget set', async () => {
    const s = setup();
    const l = openLedger(s.db);
    seedCost(l, 1100, 'sess-1', 1.5);
    l.close();
    expect((await run([], s)).out).toContain('no budget set');
  });
});

describe('forecast --line', () => {
  it('starts with the budget line', async () => {
    const s = setup();
    seed(s);
    const r = await run(['--line'], s);
    expect(r.out.startsWith('[agent-budget] 5h: 30% used')).toBe(true);
    expect(r.out.endsWith('\n')).toBe(true);
  });

  it('prints nothing when there is no data', async () => {
    const r = await run(['--line'], setup());
    expect(r).toEqual({ code: 0, out: '', err: '' });
  });
});

describe('forecast flags and failures', () => {
  it.each([['--agent', 'bogus'], ['--agent'], ['--bogus'], ['--json', '--line'], ['extra']])('%j exits 2 with usage on stderr', async (...args) => {
    const r = await run(args, setup());
    expect(r.code).toBe(2);
    expect(r.out).toBe('');
    expect(r.err).toContain('usage: agent-budget forecast');
  });

  it('a broken config is reported on stderr but the forecast still prints', async () => {
    const s = setup();
    seed(s);
    writeFileSync(s.env.AGENT_BUDGET_CONFIG!, '{ nope');
    const r = await run(['--json'], s);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).agents).toHaveLength(1);
    expect(r.err).toContain(s.env.AGENT_BUDGET_CONFIG!);
  });

  it('a corrupt ledger is reported (stderr, exit 1, log entry), not silently swallowed', async () => {
    const s = setup();
    writeFileSync(s.db, Buffer.alloc(4096, 7));
    const r = await run(['--json'], s);
    expect(r.code).toBe(1);
    expect(r.out).toBe('');
    expect(r.err).toContain('agent-budget forecast');
  });
});

describe('forecast e2e (built CLI)', () => {
  it('prints the table with clean stderr', async () => {
    const s = setup();
    seed(s);
    const r = await runCli(['forecast'], { env: s.env });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).toContain('1h10m');
  });
});
