import type { Config } from './config.js';
import { WINDOW_SEC, forecastDollars, forecastWindow, windowPoints, type Forecast, type WindowName } from './forecast.js';
import { startOfLocalDay, type Ledger } from './ledger.js';
import type { Agent, Snapshot } from './types.js';

export type Scope = 'five_hour' | 'seven_day' | 'session' | 'daily';
export type Unit = 'percent' | 'usd';

export interface BudgetItem {
  agent: Agent;
  scope: Scope;
  unit: Unit;
  used: number;
  limit: number | null;
  remaining: number | null;
  resetsAt: number | null;
  hardCap: number | null;
  forecast: Forecast | null;
  /** ts (epoch seconds) of the newest snapshot this item was computed from; null when unknown. */
  asOf: number | null;
}
export interface Report {
  generatedAt: number;
  items: BudgetItem[];
  /**
   * ts of the newest ledger row for the queried agent(s), set only when `items` is empty (null = the ledger has no
   * rows at all). Lets the table tell an empty ledger from data that has merely expired. Not part of any JSON view.
   */
  lastDataTs?: number | null;
}
export interface CapBreach { agent: Agent; scope: Scope; unit: Unit; used: number; cap: number; message: string }

/** A session's cost row older than this is not "the current session". */
export const SESSION_STALE_SEC = 21600;
const AGENTS: readonly Agent[] = ['claude-code', 'opencode'];
const PLAN_ROWS = 200;
const DAY_SEC = 86400;

type Query = { agent?: Agent; sessionId?: string };

function windowItem(agent: Agent, w: WindowName, rows: Snapshot[], cfg: Config, now: number): BudgetItem | null {
  const cur = rows[rows.length - 1];
  const used = w === 'five_hour' ? cur?.fiveHourPct : cur?.sevenDayPct;
  const resetsAt = w === 'five_hour' ? cur?.fiveHourResetsAt : cur?.sevenDayResetsAt;
  if (used === null || used === undefined || resetsAt === null || resetsAt === undefined || resetsAt <= now) return null;
  const hardCap = (w === 'five_hour' ? cfg.hardCaps.fiveHourPercent : cfg.hardCaps.sevenDayPercent) ?? null;
  return {
    agent, scope: w, unit: 'percent', used, limit: 100, remaining: Math.max(0, 100 - used), resetsAt, hardCap,
    forecast: forecastWindow(windowPoints(rows, w, resetsAt), { limit: 100, resetsAt, nowSec: now, windowSec: WINDOW_SEC[w] }),
    asOf: cur?.ts ?? null,
  };
}

function planItems(l: Ledger, agent: Agent, cfg: Config, now: number): BudgetItem[] {
  const rows = l.recent({ agent, kind: 'plan-window', limit: PLAN_ROWS });
  return (['five_hour', 'seven_day'] as const).flatMap((w) => windowItem(agent, w, rows, cfg, now) ?? []);
}

function sessionRow(l: Ledger, agent: Agent, q: Query, now: number): Snapshot | null {
  const rows = l.recent({ agent, kind: 'session-cost', sessionId: q.sessionId, limit: 1 });
  const row = rows[rows.length - 1];
  if (!row || row.costUsd === null) return null;
  return q.sessionId !== undefined || now - row.ts <= SESSION_STALE_SEC ? row : null;
}

function sessionItem(l: Ledger, agent: Agent, cfg: Config, now: number, q: Query): BudgetItem | null {
  const row = sessionRow(l, agent, q, now);
  if (!row || row.sessionId === null || row.costUsd === null) return null;
  const limit = cfg.budgets.sessionUsd ?? null;
  // restart-aware cumulative total: a plugin restart (stored total drops) must not lower the session's spend
  const series = l.sessionCostSeries(agent, row.sessionId);
  const used = series[series.length - 1]?.value ?? row.costUsd;
  const points = series.slice(-PLAN_ROWS);
  return {
    agent, scope: 'session', unit: 'usd', used, limit,
    remaining: limit === null ? null : Math.max(0, limit - used),
    resetsAt: null, hardCap: cfg.hardCaps.sessionUsd ?? null,
    forecast: limit === null ? null : forecastDollars(points, { limit, nowSec: now, periodEndSec: null }),
    asOf: row.ts,
  };
}

function dailyItem(l: Ledger, agent: Agent, cfg: Config, now: number): BudgetItem | null {
  const dayStart = startOfLocalDay(now);
  const series = l.dailyCostSeries(agent, dayStart);
  const last = series[series.length - 1];
  if (!last) return null;
  const limit = cfg.budgets.dailyUsd ?? null;
  const periodEnd = dayStart + DAY_SEC;
  return {
    agent, scope: 'daily', unit: 'usd', used: last.value, limit,
    remaining: limit === null ? null : Math.max(0, limit - last.value),
    resetsAt: periodEnd, hardCap: cfg.hardCaps.dailyUsd ?? null,
    forecast: limit === null ? null : forecastDollars(series, { limit, nowSec: now, periodEndSec: periodEnd }),
    asOf: last.ts,
  };
}

/** Per-agent budget report (never mixes agents). Pure given the ledger contents and the injected `nowSec`. */
export function buildReport(l: Ledger, cfg: Config, nowSec: number, q: Query = {}): Report {
  const items: BudgetItem[] = [];
  for (const agent of q.agent ? [q.agent] : AGENTS) {
    for (const it of [
      ...planItems(l, agent, cfg, nowSec),
      sessionItem(l, agent, cfg, nowSec, q),
      dailyItem(l, agent, cfg, nowSec),
    ]) if (it) items.push(it);
  }
  if (items.length > 0) return { generatedAt: nowSec, items };
  const newest = l.recent({ agent: q.agent, limit: 1 })[0];
  return { generatedAt: nowSec, items, lastDataTs: newest?.ts ?? null };
}

const LABEL: Record<Scope, string> = { five_hour: '5h', seven_day: '7d', session: 'session', daily: 'daily' };

function describeBreach(i: BudgetItem, cap: number): string {
  const fmt = (n: number): string => (i.unit === 'usd' ? `$${n.toFixed(2)}` : `${Math.round(n)}%`);
  return `${i.agent} ${LABEL[i.scope]}: ${fmt(i.used)} used, cap ${fmt(cap)}`;
}

/** First item at or over its explicit hard cap, or null. Items without a cap never breach. */
export function findHardCapBreach(r: Report): CapBreach | null {
  for (const i of r.items) {
    if (i.hardCap !== null && i.used >= i.hardCap) {
      return { agent: i.agent, scope: i.scope, unit: i.unit, used: i.used, cap: i.hardCap, message: describeBreach(i, i.hardCap) };
    }
  }
  return null;
}
