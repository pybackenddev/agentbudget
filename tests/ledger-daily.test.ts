import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { buildReport } from '../src/core/budget.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { DAILY_BASELINE_SQL, DAILY_TODAY_SQL, SESSION_ROWS_SQL, openLedger, type Ledger } from '../src/core/ledger.js';
import { MIGRATIONS } from '../src/core/migrations.js';
import type { Agent } from '../src/core/types.js';
import { seedCost, tmpDb } from './helpers.js';

beforeAll(() => { process.env.TZ = 'UTC'; });

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const DAY = 1_700_006_400; // 00:00 UTC
const NOW = DAY + 43_200;

const cleanups: Array<() => void> = [];
const ledgers: Ledger[] = [];
function fresh(): { l: Ledger; path: string } {
  const d = tmpDb();
  cleanups.push(d.cleanup);
  const l = openLedger(d.path);
  ledgers.push(l);
  return { l, path: d.path };
}
afterEach(() => {
  while (ledgers.length) ledgers.pop()!.close();
  while (cleanups.length) cleanups.pop()!();
});

const last = (l: Ledger, a: Agent | undefined = 'claude-code'): number => l.dailyCostSeries(a, DAY).at(-1)!.value;

describe('dailyCostSeries: cumulative restarts (I2)', () => {
  it('$1,$2,$3,$0.5,$1.5 for one session counts every segment: daily $4.50', () => {
    const { l } = fresh();
    [1, 2, 3, 0.5, 1.5].forEach((c, i) => seedCost(l, DAY + 100 + i * 100, 's', c));
    const series = l.dailyCostSeries('claude-code', DAY);
    expect(series.map((p) => p.value)).toEqual([1, 2, 3, 3.5, 4.5]);
  });

  it('a restart right after the day boundary: baseline $3 yesterday, $0.5 today -> $0.50 (not $0)', () => {
    const { l } = fresh();
    seedCost(l, DAY - 50, 's', 3);
    seedCost(l, DAY + 10, 's', 0.5);
    seedCost(l, DAY + 20, 's', 1.25);
    expect(last(l)).toBeCloseTo(1.25);
  });

  it('day-boundary baseline without a restart is unchanged ($3 yesterday, $4 -> $5 today = $2)', () => {
    const { l } = fresh();
    seedCost(l, DAY - 50, 's', 3);
    seedCost(l, DAY + 10, 's', 4);
    seedCost(l, DAY + 20, 's', 5);
    expect(l.dailyCostSeries('claude-code', DAY).map((p) => p.value)).toEqual([1, 2]);
  });

  it('a restart that happened BEFORE midnight only matters through the last pre-midnight row', () => {
    const { l } = fresh();
    [1, 2, 3, 0.5].forEach((c, i) => seedCost(l, DAY - 1000 + i * 10, 's', c));
    seedCost(l, DAY + 5, 's', 0.75);
    expect(last(l)).toBeCloseTo(0.25);
  });

  it('monotonic (Claude) series is unchanged: sum of per-session last - baseline', () => {
    const { l } = fresh();
    seedCost(l, DAY - 10, 'C', 2);
    seedCost(l, DAY + 10, 'A', 1);
    seedCost(l, DAY + 20, 'B', 0.5);
    seedCost(l, DAY + 30, 'A', 3);
    seedCost(l, DAY + 40, 'C', 2.75);
    expect(l.dailyCostSeries('claude-code', DAY).map((p) => p.value)).toEqual([1, 1.5, 3.5, 4.25]);
  });

  it('session item (used) does not go DOWN after a restart; a monotonic session still shows its latest value', () => {
    const { l } = fresh();
    [1, 2, 3, 0.5].forEach((c, i) => seedCost(l, NOW - 400 + i * 100, 'r', c));
    seedCost(l, NOW - 50, 'mono', 7);
    const used = (sid: string): number =>
      buildReport(l, DEFAULT_CONFIG, NOW, { agent: 'claude-code', sessionId: sid }).items.find((i) => i.scope === 'session')!.used;
    expect(used('r')).toBeCloseTo(3.5);
    expect(used('mono')).toBe(7);
  });
});

interface Row { ts: number; agent: Agent; sid: string; cost: number }

/** Reference: full history per (agent, session), increments from 0, today's rows only. */
function brute(rows: Row[], agent: Agent | undefined): number[] {
  const sorted = rows.map((r, id) => ({ ...r, id })).sort((a, b) => a.ts - b.ts || a.id - b.id);
  const prev = new Map<string, number>();
  let total = 0;
  const out: number[] = [];
  for (const r of sorted) {
    if (agent && r.agent !== agent) continue;
    const k = `${r.agent}|${r.sid}`;
    const p = prev.get(k) ?? 0;
    prev.set(k, r.cost);
    if (r.ts < DAY) continue;
    total += r.cost >= p ? r.cost - p : r.cost;
    out.push(total);
  }
  return out;
}

describe('dailyCostSeries: matches a brute-force reference on randomized ledgers (I1)', () => {
  it.each([1, 2, 3, 4])('seed %i', (seed) => {
    let x = seed * 7919;
    const rnd = (): number => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
    const { l } = fresh();
    const rows: Row[] = [];
    for (let i = 0; i < 400; i++) {
      const ts = DAY - 2000 + i * 11 + Math.floor(rnd() * 5);
      const agent: Agent = rnd() < 0.7 ? 'claude-code' : 'opencode';
      const sid = `s${Math.floor(rnd() * 6)}`;
      const cost = Math.round(rnd() * 500) / 100;
      if (l.insert({ ts, agent, kind: 'session-cost', sessionId: sid, model: null, costUsd: cost, inputTokens: null, outputTokens: null,
        fiveHourPct: null, fiveHourResetsAt: null, sevenDayPct: null, sevenDayResetsAt: null })) rows.push({ ts, agent, sid, cost });
    }
    for (const a of [undefined, 'claude-code', 'opencode'] as const) {
      const got = l.dailyCostSeries(a, DAY).map((p) => p.value);
      const want = brute(rows, a);
      expect(got).toHaveLength(want.length);
      got.forEach((v, i) => expect(v).toBeCloseTo(want[i]!, 9));
    }
  });
});

describe('daily query plan stays index-driven with a large ledger (I1)', () => {
  it('30k rows: every daily/session statement is an indexed SEARCH, never a full SCAN of snapshots', () => {
    const { l, path } = fresh();
    l.close();
    ledgers.length = 0;
    const raw = new DatabaseSync(path);
    raw.exec('BEGIN');
    const ins = raw.prepare(`INSERT INTO snapshots(ts,agent,kind,session_id,cost_usd) VALUES (?,?,?,?,?)`);
    for (let i = 0; i < 30_000; i++) ins.run(DAY - 86400 * 30 + i * 60, i % 2 ? 'opencode' : 'claude-code', 'session-cost', `s${i % 300}`, (i % 50) * 0.1);
    for (let i = 0; i < 20; i++) ins.run(DAY + i * 60, 'claude-code', 'session-cost', `s${i % 3}`, 100 + i);
    raw.exec('COMMIT');
    const l2 = openLedger(path);
    ledgers.push(l2);
    expect(l2.dailyCostSeries('claude-code', DAY)).toHaveLength(20);
    expect(l2.dailyCostSeries(undefined, DAY)).toHaveLength(20);
    const plan = (sql: string, args: Array<string | number>): string[] =>
      (raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>).map((r) => r.detail);
    const all = [
      ...plan(DAILY_TODAY_SQL, ['claude-code', 'claude-code', DAY]),
      ...plan(DAILY_BASELINE_SQL, ['claude-code', 's1', DAY]),
      ...plan(SESSION_ROWS_SQL, ['claude-code', 's1']),
    ];
    expect(all.length).toBeGreaterThanOrEqual(3);
    for (const d of all) expect(d).not.toMatch(/SCAN snapshots/); // a temp B-tree for today's few rows is fine
    expect(all.filter((d) => /SEARCH snapshots USING (COVERING )?INDEX/.test(d))).toHaveLength(3);
    raw.close();
  });
});

describe('migration 2 (I1)', () => {
  const schema = (p: string): string => {
    const r = new DatabaseSync(p);
    const rows = r.prepare("SELECT name, tbl_name, sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY name").all();
    const v = (r.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    r.close();
    return JSON.stringify([v, rows]);
  };

  it('a version-1 database upgrades to exactly the schema a fresh database gets, keeps its data, and reopening is a no-op', () => {
    expect(MIGRATIONS).toHaveLength(2);
    const { l, path: freshPath } = fresh();
    l.close();
    ledgers.length = 0;
    const d = tmpDb();
    cleanups.push(d.cleanup);
    const old = new DatabaseSync(d.path);
    old.exec(MIGRATIONS[0]!);
    old.exec('PRAGMA user_version = 1');
    old.exec("INSERT INTO snapshots(ts,agent,kind,session_id,cost_usd) VALUES (5,'claude-code','session-cost','s',1)");
    old.close();
    const up = openLedger(d.path);
    expect(up.recent({})).toHaveLength(1);
    up.close();
    expect(schema(d.path)).toBe(schema(freshPath));
    openLedger(d.path).close();
    expect(schema(d.path)).toBe(schema(freshPath));
    expect((JSON.parse(schema(freshPath)) as [number])[0]).toBe(2);
  });

  it('the migration SQL itself is idempotent', () => {
    const d = tmpDb();
    cleanups.push(d.cleanup);
    const db = new DatabaseSync(d.path);
    for (const m of MIGRATIONS) db.exec(m);
    expect(() => db.exec(MIGRATIONS[1]!)).not.toThrow();
    db.close();
  });
});
