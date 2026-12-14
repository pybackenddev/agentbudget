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
  /** Cumulative $ today, one point per `session-cost` row ONLY. Per session: increments since its last pre-today row; restarts add on top. */
  dailyCostSeries(agent: Agent | undefined, dayStartTs: number): Point[];
  /**
   * One session's cumulative spend over time (oldest first). A decrease in the stored total is a counter restart:
   * the previous peak is kept and the new segment added on top, so the series never goes down.
   */
  sessionCostSeries(agent: Agent, sessionId: string): Point[];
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

const AGENTS: readonly Agent[] = ['claude-code', 'opencode'];
const ROW_OK = `kind='session-cost' AND session_id IS NOT NULL AND cost_usd IS NOT NULL`;

/** Today's session-cost rows: served by idx_snapshots_agent_kind_ts (agent IN probes, kind, ts range). Args: agent, agent, dayStart. */
export const DAILY_TODAY_SQL =
  `SELECT ts, agent, session_id, cost_usd FROM snapshots WHERE ${ROW_OK} AND agent IN (?,?) AND ts>=? ORDER BY ts, id`;
/** One session's last cost before today: idx_snapshots_session_ts probe, newest first, LIMIT 1. Args: agent, session, dayStart. */
export const DAILY_BASELINE_SQL =
  `SELECT cost_usd FROM snapshots WHERE ${ROW_OK} AND agent=? AND session_id=? AND ts<? ORDER BY ts DESC, id DESC LIMIT 1`;
/** All of one session's cost rows, oldest first. Args: agent, session. */
export const SESSION_ROWS_SQL =
  `SELECT ts, cost_usd FROM snapshots WHERE ${ROW_OK} AND agent=? AND session_id=? ORDER BY ts, id`;

/**
 * How much spend a cumulative-cost row adds on top of the previous row of its session. A decrease means the
 * counter restarted (OpenCode's plugin accumulator restarts at 0 on a plugin restart; Claude's total is
 * monotonic and never takes this branch): the new segment's value is all new spend, on top of the old peak.
 */
function increment(prev: number, cost: number): number {
  return cost >= prev ? cost - prev : cost;
}

function dailyCostSeries(db: Db, agent: Agent | undefined, dayStartTs: number): Point[] {
  const agents = agent ? [agent, agent] : [AGENTS[0]!, AGENTS[1]!];
  const today = db.prepare(DAILY_TODAY_SQL).all(...agents, dayStartTs) as Row[];
  const baseStmt = db.prepare(DAILY_BASELINE_SQL);
  const prev = new Map<string, number>();
  let total = 0;
  const out: Point[] = [];
  for (const r of today) {
    const key = `${r.agent}\u0000${r.session_id}`;
    if (!prev.has(key)) {
      const b = baseStmt.get(r.agent as string, r.session_id as string, dayStartTs) as Row | undefined;
      prev.set(key, (b?.cost_usd as number | undefined) ?? 0); // only sessions seen today need a baseline
    }
    const cost = r.cost_usd as number;
    total += increment(prev.get(key)!, cost);
    prev.set(key, cost);
    out.push({ ts: r.ts as number, value: total });
  }
  return out;
}

function sessionCostSeries(db: Db, agent: Agent, sessionId: string): Point[] {
  const rows = db.prepare(SESSION_ROWS_SQL).all(agent, sessionId) as Row[];
  let prev = 0;
  let total = 0;
  return rows.map((r) => {
    const cost = r.cost_usd as number;
    total += increment(prev, cost);
    prev = cost;
    return { ts: r.ts as number, value: total };
  });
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
    sessionCostSeries: (agent, sessionId) => sessionCostSeries(db, agent, sessionId),
    close: () => db.close(),
  };
}
