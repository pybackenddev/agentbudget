import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { migrate } from './migrations.js';
import { loadDatabaseSync, type Db } from './sqlite.js';
import type { Agent, Kind, NewSnapshot, Point, Snapshot } from './types.js';

export const MIN_DUP_INTERVAL_SEC = 30;

export interface RecentQuery { agent?: Agent; kind?: Kind; sessionId?: string; sinceTs?: number; limit?: number }

export interface Ledger {
  /** false when dropped as a duplicate. */
  insert(s: NewSnapshot): boolean;
  /** With `limit`: the NEWEST N rows, returned ts ascending. */
  recent(q: RecentQuery): Snapshot[];
  /** Cumulative $ today, one point per `session-cost` row ONLY. */
  dailyCostSeries(agent: Agent | undefined, dayStartTs: number): Point[];
  close(): void;
}

type Row = Record<string, number | string | null>;

const COLS = ['ts', 'agent', 'kind', 'session_id', 'model', 'cost_usd', 'input_tokens', 'output_tokens',
  'five_hour_pct', 'five_hour_resets_at', 'seven_day_pct', 'seven_day_resets_at'] as const;

function toSnapshot(r: Row): Snapshot {
  return {
    id: r.id as number, ts: r.ts as number, agent: r.agent as Agent, kind: r.kind as Kind,
    sessionId: r.session_id as string | null, model: r.model as string | null,
    costUsd: r.cost_usd as number | null, inputTokens: r.input_tokens as number | null,
    outputTokens: r.output_tokens as number | null, fiveHourPct: r.five_hour_pct as number | null,
    fiveHourResetsAt: r.five_hour_resets_at as number | null, sevenDayPct: r.seven_day_pct as number | null,
    sevenDayResetsAt: r.seven_day_resets_at as number | null,
  };
}

function values(s: NewSnapshot): Array<number | string | null> {
  return [s.ts, s.agent, s.kind, s.sessionId, s.model, s.costUsd, s.inputTokens, s.outputTokens,
    s.fiveHourPct, s.fiveHourResetsAt, s.sevenDayPct, s.sevenDayResetsAt];
}

function isBusy(e: unknown): boolean {
  return /busy|locked/i.test(e instanceof Error ? e.message : String(e));
}

export function defaultDbPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_BUDGET_DB) return env.AGENT_BUDGET_DB;
  const base = env.XDG_DATA_HOME ? env.XDG_DATA_HOME : join(env.HOME || homedir(), '.local', 'share');
  return join(base, 'agent-budget', 'ledger.db');
}

export function startOfLocalDay(nowSec: number): number {
  const d = new Date(nowSec * 1000);
  d.setHours(0, 0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

function sameValues(a: Row, s: NewSnapshot): boolean {
  const mine = values(s);
  return COLS.every((c, i) => c === 'ts' || a[c] === mine[i]);
}

function insertOnce(db: Db, s: NewSnapshot): boolean {
  db.exec('BEGIN IMMEDIATE');
  try {
    const last = db.prepare(
      `SELECT ${COLS.join(',')} FROM snapshots WHERE agent=? AND kind=? AND session_id IS ?
       ORDER BY ts DESC, id DESC LIMIT 1`,
    ).get(s.agent, s.kind, s.sessionId) as Row | undefined;
    if (last && Math.abs(s.ts - (last.ts as number)) < MIN_DUP_INTERVAL_SEC && sameValues(last, s)) {
      db.exec('COMMIT');
      return false;
    }
    db.prepare(`INSERT INTO snapshots(${COLS.join(',')}) VALUES (${COLS.map(() => '?').join(',')})`).run(...values(s));
    db.exec('COMMIT');
    return true;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* none open */ }
    throw e;
  }
}

function recent(db: Db, q: RecentQuery): Snapshot[] {
  const where: string[] = [];
  const args: Array<string | number> = [];
  if (q.agent) { where.push('agent=?'); args.push(q.agent); }
  if (q.kind) { where.push('kind=?'); args.push(q.kind); }
  if (q.sessionId) { where.push('session_id=?'); args.push(q.sessionId); }
  if (q.sinceTs !== undefined) { where.push('ts>=?'); args.push(q.sinceTs); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const lim = q.limit !== undefined ? `LIMIT ${Math.max(0, Math.floor(q.limit))}` : '';
  const rows = db.prepare(`SELECT * FROM snapshots ${w} ORDER BY ts DESC, id DESC ${lim}`).all(...args) as Row[];
  return rows.reverse().map(toSnapshot);
}

function dailyCostSeries(db: Db, agent: Agent | undefined, dayStartTs: number): Point[] {
  const a = agent ? ' AND agent=?' : '';
  const extra = agent ? [agent] : [];
  const base = db.prepare(
    `SELECT agent, session_id, cost_usd FROM snapshots WHERE kind='session-cost' AND session_id IS NOT NULL
     AND cost_usd IS NOT NULL AND ts<?${a} ORDER BY ts, id`,
  ).all(dayStartTs, ...extra) as Row[];
  const baseline = new Map<string, number>();
  for (const r of base) baseline.set(`${r.agent}\u0000${r.session_id}`, r.cost_usd as number);
  const today = db.prepare(
    `SELECT ts, agent, session_id, cost_usd FROM snapshots WHERE kind='session-cost' AND session_id IS NOT NULL
     AND cost_usd IS NOT NULL AND ts>=?${a} ORDER BY ts, id`,
  ).all(dayStartTs, ...extra) as Row[];
  const contrib = new Map<string, number>();
  let total = 0;
  const out: Point[] = [];
  for (const r of today) {
    const key = `${r.agent}\u0000${r.session_id}`;
    const c = Math.max(0, (r.cost_usd as number) - (baseline.get(key) ?? 0));
    total += c - (contrib.get(key) ?? 0);
    contrib.set(key, c);
    out.push({ ts: r.ts as number, value: total });
  }
  return out;
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Retry on SQLITE_BUSY/LOCKED with bounded backoff. Needed because SQLite does not always
 * invoke the busy handler (busy_timeout) for the journal_mode switch or lock upgrades during a
 * concurrent first open; it returns "database is locked" immediately.
 */
function withBusyRetry<T>(fn: () => T, budgetMs = 5000): T {
  const deadline = Date.now() + budgetMs;
  for (let delay = 2; ; delay = Math.min(delay * 2, 50)) {
    try {
      return fn();
    } catch (e) {
      if (!isBusy(e) || Date.now() >= deadline) throw e;
      sleepMs(delay + Math.floor(Math.random() * delay));
    }
  }
}

function enableWal(db: Db): void {
  const mode = (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode;
  if (mode.toLowerCase() !== 'wal') db.exec('PRAGMA journal_mode=WAL'); // WAL is persistent: switch once
}

function openDb(path: string, busyMs: number): Db {
  const Ctor = loadDatabaseSync();
  const db = new Ctor(path);
  try {
    db.exec(`PRAGMA busy_timeout=${Math.max(0, Math.floor(busyMs))}`); // FIRST: switching to WAL takes a lock
    withBusyRetry(() => enableWal(db), busyMs);
    withBusyRetry(() => migrate(db), busyMs);
    return db;
  } catch (e) {
    try { db.close(); } catch { /* ignore */ }
    throw e;
  }
}

export const DEFAULT_BUSY_MS = 5000;

/**
 * Open (creating and migrating if needed) the ledger.
 *
 * `busyMs` bounds how long open and later statements wait on another process's lock before throwing;
 * latency-sensitive callers (the hook) pass a short deadline.
 */
export function openLedger(path: string = defaultDbPath(), opts: { busyMs?: number } = {}): Ledger {
  mkdirSync(dirname(path), { recursive: true });
  const db = openDb(path, opts.busyMs ?? DEFAULT_BUSY_MS);
  return {
    insert(s) {
      try {
        return insertOnce(db, s);
      } catch (e) {
        if (!isBusy(e)) throw e;
        return insertOnce(db, s);
      }
    },
    recent: (q) => recent(db, q),
    dailyCostSeries: (agent, dayStartTs) => dailyCostSeries(db, agent, dayStartTs),
    close: () => db.close(),
  };
}
