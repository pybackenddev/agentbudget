import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { MIN_DUP_INTERVAL_SEC, openLedger, type Ledger } from '../src/core/ledger.js';
import { ingestStatusline } from '../src/core/statusline.js';
import type { NewSnapshot } from '../src/core/types.js';
import { tmpDb } from './helpers.js';

const T0 = 1_000_000;

function snap(over: Partial<NewSnapshot> = {}): NewSnapshot {
  return {
    ts: T0, agent: 'claude-code', kind: 'session-cost', sessionId: 's1', model: null,
    costUsd: 1, inputTokens: null, outputTokens: null,
    fiveHourPct: null, fiveHourResetsAt: null, sevenDayPct: null, sevenDayResetsAt: null,
    ...over,
  };
}

const cleanups: Array<() => void> = [];
const ledgers: Ledger[] = [];
function fresh(): { l: Ledger; path: string } {
  const db = tmpDb();
  cleanups.push(db.cleanup);
  const l = openLedger(db.path);
  ledgers.push(l);
  return { l, path: db.path };
}
afterEach(() => {
  while (ledgers.length) ledgers.pop()!.close();
  while (cleanups.length) cleanups.pop()!();
});

describe('ledger', () => {
  it('opens a fresh db at user_version 2 with the snapshots table', () => {
    const { l, path } = fresh();
    l.close();
    ledgers.length = 0;
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(path);
    expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
    const t = raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='snapshots'").all();
    expect(t).toHaveLength(1);
    raw.close();
  });

  it('insert then recent returns ts-ascending rows filtered by agent and kind', () => {
    const { l } = fresh();
    l.insert(snap({ ts: T0 + 200, sessionId: 'b', costUsd: 2 }));
    l.insert(snap({ ts: T0, sessionId: 'a', costUsd: 1 }));
    l.insert(snap({ ts: T0 + 100, agent: 'opencode', sessionId: 'c' }));
    l.insert(snap({ ts: T0 + 50, kind: 'plan-window', sessionId: null, costUsd: null, fiveHourPct: 5, fiveHourResetsAt: T0 + 9000 }));
    const cc = l.recent({ agent: 'claude-code', kind: 'session-cost' });
    expect(cc.map((r) => r.ts)).toEqual([T0, T0 + 200]);
    expect(cc[0]!.id).toBeTypeOf('number');
    expect(l.recent({ agent: 'opencode' })).toHaveLength(1);
    expect(l.recent({ kind: 'plan-window' })[0]!.fiveHourPct).toBe(5);
    expect(l.recent({ sessionId: 'a' })).toHaveLength(1);
    expect(l.recent({ sinceTs: T0 + 100 }).map((r) => r.ts)).toEqual([T0 + 50, T0 + 100, T0 + 200].filter((t) => t >= T0 + 100));
  });

  it('drops an identical row for the same agent/kind/session within MIN_DUP_INTERVAL_SEC (30) but keeps it at 31s or when a value changes', () => {
    const { l } = fresh();
    expect(MIN_DUP_INTERVAL_SEC).toBe(30);
    expect(l.insert(snap())).toBe(true);
    expect(l.insert(snap({ ts: T0 + 10 }))).toBe(false);
    expect(l.insert(snap({ ts: T0 + 10, costUsd: 1.5 }))).toBe(true);
    expect(l.insert(snap({ ts: T0 + 10 + 31, costUsd: 1.5 }))).toBe(true);
    expect(l.insert(snap({ ts: T0 + 10 + 31, sessionId: 'other', costUsd: 1.5 }))).toBe(true);
    expect(l.recent({})).toHaveLength(4);
  });

  it('dailyCostSeries sums per-session cost since local midnight', () => {
    const { l } = fresh();
    const dayStart = T0;
    l.insert(snap({ ts: dayStart - 100, sessionId: 'C', costUsd: 2.0 }));
    l.insert(snap({ ts: dayStart + 10, sessionId: 'A', costUsd: 1.0 }));
    l.insert(snap({ ts: dayStart + 20, sessionId: 'B', costUsd: 0.5 }));
    l.insert(snap({ ts: dayStart + 30, sessionId: 'A', costUsd: 3.0 }));
    l.insert(snap({ ts: dayStart + 40, sessionId: 'C', costUsd: 2.75 }));
    const series = l.dailyCostSeries('claude-code', dayStart);
    expect(series).toHaveLength(4);
    expect(series.map((p) => p.ts)).toEqual([dayStart + 10, dayStart + 20, dayStart + 30, dayStart + 40]);
    expect(series[0]!.value).toBeCloseTo(1.0);
    expect(series[1]!.value).toBeCloseTo(1.5);
    expect(series[2]!.value).toBeCloseTo(3.5);
    expect(series[3]!.value).toBeCloseTo(4.25); // A 3.0 + B 0.5 + C 0.75
    l.insert(snap({ ts: dayStart + 50, agent: 'opencode', sessionId: 'O', costUsd: 10 }));
    expect(l.dailyCostSeries('claude-code', dayStart).at(-1)!.value).toBeCloseTo(4.25);
    expect(l.dailyCostSeries(undefined, dayStart).at(-1)!.value).toBeCloseTo(14.25);
  });

  it('recent({limit:2}) returns the NEWEST 2 rows, ts ascending', () => {
    const { l } = fresh();
    for (let i = 0; i < 5; i++) l.insert(snap({ ts: T0 + i * 100, costUsd: i }));
    expect(l.recent({ limit: 2 }).map((r) => r.ts)).toEqual([T0 + 300, T0 + 400]);
  });

  it('plan-window rows carry null cost_usd/session_id (via ingestStatusline) and dailyCostSeries counts only session-cost rows', () => {
    const { l } = fresh();
    const n = ingestStatusline(l, {
      sessionId: 'sess', model: 'm', costUsd: 2.5,
      fiveHour: { pct: 40, resetsAt: T0 + 5000 }, sevenDay: null,
    }, T0 + 10);
    expect(n).toBe(2);
    const pw = l.recent({ kind: 'plan-window' });
    expect(pw).toHaveLength(1);
    expect(pw[0]!.costUsd).toBeNull();
    expect(pw[0]!.sessionId).toBeNull();
    const series = l.dailyCostSeries('claude-code', T0);
    expect(series).toHaveLength(1);
    expect(series[0]!.value).toBeCloseTo(2.5);
  });

  it('rejects an unknown agent value', () => {
    const { l } = fresh();
    expect(() => l.insert(snap({ agent: 'bogus' as never }))).toThrow();
  });
});

describe('openLedger busy deadline', () => {
  it('busyMs bounds how long open waits on an external lock, then throws', () => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const d = tmpDb();
    try {
      const raw = new DatabaseSync(d.path); // rollback-journal mode: EXCLUSIVE blocks readers
      raw.exec('CREATE TABLE t(x)');
      raw.exec('BEGIN EXCLUSIVE');
      const t0 = Date.now();
      expect(() => openLedger(d.path, { busyMs: 150 })).toThrow(/locked|busy/i);
      expect(Date.now() - t0).toBeLessThan(2000);
      raw.exec('ROLLBACK');
      raw.close();
    } finally {
      d.cleanup();
    }
  });
});
