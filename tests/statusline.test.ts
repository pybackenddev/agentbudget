import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { main } from '../src/cli.js';
import { openLedger } from '../src/core/ledger.js';
import { compactLine, ingestStatusline, parseStatusline, type ParsedStatusline } from '../src/core/statusline.js';
import { fakeIo, loadFixture, runCli, tmpDb } from './helpers.js';

// Fixture resets_at values are in the past: always inject `now`, never read the clock.
const NOW = 1_797_280_000;
const cleanups: Array<() => void> = [];
function db(): { path: string; env: NodeJS.ProcessEnv } {
  const d = tmpDb();
  cleanups.push(d.cleanup);
  return { path: d.path, env: { AGENT_BUDGET_DB: d.path, AGENT_BUDGET_NOW: String(NOW) } };
}
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function rows(path: string) {
  const l = openLedger(path);
  try { return l.recent({}); } finally { l.close(); }
}
function ingest(raw: string): ReturnType<typeof rows> {
  const d = db();
  const l = openLedger(d.path);
  const p = parseStatusline(raw);
  expect(p).not.toBeNull();
  ingestStatusline(l, p!, NOW);
  l.close();
  return rows(d.path);
}
const payload = (o: object): string => JSON.stringify({ session_id: 'sx', ...o });

describe('parseStatusline', () => {
  it('parses the full fixture', () => {
    const f = JSON.parse(loadFixture('statusline-full.json'));
    const p = parseStatusline(loadFixture('statusline-full.json'))!;
    expect(p.sessionId).toBe(f.session_id);
    expect(p.costUsd).toBe(f.cost.total_cost_usd);
    expect(p.fiveHour).toEqual({ pct: f.rate_limits.five_hour.used_percentage, resetsAt: f.rate_limits.five_hour.resets_at });
    expect(p.sevenDay).toEqual({ pct: f.rate_limits.seven_day.used_percentage, resetsAt: f.rate_limits.seven_day.resets_at });
    expect(typeof p.model).toBe('string');
    expect(typeof parseStatusline(payload({ model: 'plain-model' }))!.model).toBe('string');
    expect(parseStatusline(payload({ model: 'plain-model' }))!.model).toBe('plain-model');
  });

  it('empty stdin, "{", "null", "[]", "42" and 5 MB of garbage all return null from parseStatusline', () => {
    for (const raw of ['', '{', 'null', '[]', '42', 'x'.repeat(5 * 1024 * 1024)]) {
      expect(parseStatusline(raw)).toBeNull();
    }
  });

  it('non-numeric, negative or NaN used_percentage drops that window, keeps the rest', () => {
    const r = parseStatusline(payload({
      cost: { total_cost_usd: 1 },
      rate_limits: {
        five_hour: { used_percentage: 'abc', resets_at: NOW + 1 },
        seven_day: { used_percentage: 10, resets_at: NOW + 2 },
      },
    }))!;
    expect(r.fiveHour).toBeNull();
    expect(r.sevenDay).toEqual({ pct: 10, resetsAt: NOW + 2 });
    expect(r.costUsd).toBe(1);
    for (const bad of [-5, null, 'NaN']) {
      const q = parseStatusline(payload({ rate_limits: { five_hour: { used_percentage: bad, resets_at: NOW } } }))!;
      expect(q.fiveHour).toBeNull();
    }
  });

  it('unknown extra fields are ignored', () => {
    const p = parseStatusline(payload({ whatever: { a: 1 }, future: [1, 2], cost: { total_cost_usd: 2, extra: 'x' } }))!;
    expect(p.costUsd).toBe(2);
  });
});

describe('ingestStatusline', () => {
  it('no rate_limits (API-key user): writes only a session-cost row, no plan-window row', () => {
    const r = ingest(loadFixture('statusline-no-rate-limits.json'));
    expect(r.map((x) => x.kind)).toEqual(['session-cost']);
  });

  it('only five_hour present: writes a plan-window row with sevenDay* null', () => {
    const r = ingest(loadFixture('statusline-five-hour-only.json')).filter((x) => x.kind === 'plan-window');
    expect(r).toHaveLength(1);
    expect(r[0]!.fiveHourPct).toBe(23.5);
    expect(r[0]!.fiveHourResetsAt).toBe(1797288000);
    expect(r[0]!.sevenDayPct).toBeNull();
    expect(r[0]!.sevenDayResetsAt).toBeNull();
  });

  it('cost without session_id writes no session-cost row but still writes the plan-window row', () => {
    const r = ingest(JSON.stringify({
      cost: { total_cost_usd: 3 },
      rate_limits: { five_hour: { used_percentage: 10, resets_at: NOW + 100 } },
    }));
    expect(r.map((x) => x.kind)).toEqual(['plan-window']);
  });
});

describe('compactLine', () => {
  it('formats and handles unknowns', () => {
    const p: ParsedStatusline = { sessionId: null, model: null, costUsd: 1.234, fiveHour: { pct: 41.6, resetsAt: 1 }, sevenDay: { pct: 10, resetsAt: 2 } };
    expect(compactLine(p)).toBe('5h 42% · 7d 10% · $1.23');
    expect(compactLine({ ...p, costUsd: null, fiveHour: null, sevenDay: null })).toBe('');
  });
});

describe('statusline command', () => {
  it('malformed non-empty input exits 0, writes nothing, prints nothing and logs to errors.log', async () => {
    const d = db();
    const io = fakeIo('{ not json', d.env);
    expect(await main(['statusline'], io)).toBe(0);
    expect(io.out).toBe('');
    expect(io.err).toBe('');
    expect(existsSync(d.path) ? rows(d.path) : []).toHaveLength(0);
    const log = join(dirname(d.path), 'errors.log');
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf8').length).toBeGreaterThan(0);
  });

  it('empty stdin exits 0 and logs nothing', async () => {
    const d = db();
    const io = fakeIo('', d.env);
    expect(await main(['statusline'], io)).toBe(0);
    expect(io.out).toBe('');
    expect(existsSync(join(dirname(d.path), 'errors.log'))).toBe(false);
  });

  it('--silent prints nothing; default prints compactLine', async () => {
    const d = db();
    const raw = JSON.stringify({
      session_id: 'sess-1',
      cost: { total_cost_usd: 1.23 },
      rate_limits: {
        five_hour: { used_percentage: 42, resets_at: NOW + 1000 },
        seven_day: { used_percentage: 10, resets_at: NOW + 5000 },
      },
    });
    const loud = fakeIo(raw, d.env);
    expect(await main(['statusline'], loud)).toBe(0);
    expect(loud.out.trim()).toBe('5h 42% · 7d 10% · $1.23');
    const d2 = db();
    const quiet = fakeIo(raw, d2.env);
    expect(await main(['statusline', '--silent'], quiet)).toBe(0);
    expect(quiet.out).toBe('');
    expect(rows(d2.path)).toHaveLength(2);
  });

  it('with an unwritable AGENT_BUDGET_DB path still exits 0 (fail-open)', async () => {
    const d = db();
    const blocker = join(dirname(d.path), 'blocker');
    writeFileSync(blocker, 'a file, not a directory');
    const env = { ...d.env, AGENT_BUDGET_DB: join(blocker, 'sub', 'ledger.db') };
    const io = fakeIo(loadFixture('statusline-full.json'), env);
    expect(await main(['statusline', '--silent'], io)).toBe(0);
    expect(io.err).toBe('');
  });
});

describe('statusline on a locked ledger', () => {
  it('waits at most the hook deadline (not the default 5 s), still exits 0 and shows our line under --chain', async () => {
    const d = db();
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(d.path); // rollback-journal mode: EXCLUSIVE blocks readers
    raw.exec('CREATE TABLE t(x)');
    raw.exec('BEGIN EXCLUSIVE');
    try {
      const r = await runCli(['statusline', '--chain'], { stdin: loadFixture('statusline-full.json'), env: d.env });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain('5h');
      expect(r.ms).toBeLessThan(3500); // default busy wait is 5000 ms
      expect(readFileSync(join(dirname(d.path), 'errors.log'), 'utf8')).toMatch(/statusline-ingest.*(locked|busy)/is);
    } finally {
      raw.exec('ROLLBACK');
      raw.close();
    }
  });
});
