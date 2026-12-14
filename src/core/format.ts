import type { BudgetItem, Report } from './budget.js';

export const MAX_CONTEXT_CHARS = 10000;
const PREFIX = '[agent-budget] ';

/** "2h10m", "45m", "<1m", "4d4h", "2h0m". Hours with minutes; days with hours. */
export function formatDuration(sec: number): string {
  const m = Math.floor(Math.max(0, sec) / 60);
  if (m < 1) return '<1m';
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  if (d > 0) return `${d}d${h}h`;
  return h > 0 ? `${h}h${m % 60}m` : `${m}m`;
}

const usd = (n: number): string => `$${n.toFixed(2)}`;

function planSegment(i: BudgetItem, now: number): string {
  let s = `${i.scope === 'five_hour' ? '5h' : '7d'}: ${Math.round(i.used)}% used`;
  if (i.resetsAt !== null) s += `, resets in ${formatDuration(i.resetsAt - now)}`;
  const f = i.forecast;
  if (f && f.status === 'ok' && f.hitsBeforeReset && f.secondsToLimit !== null) s += `, limit in ~${formatDuration(f.secondsToLimit)}`;
  return s;
}

function dollarSegment(i: BudgetItem): string {
  const label = i.scope === 'session' ? 'session' : 'today';
  const base = `${label}: ${usd(i.used)}${i.limit === null ? '' : ` of ${usd(i.limit)}`}`;
  const f = i.forecast;
  return f && f.status === 'ok' && f.hitsBeforeReset && f.secondsToLimit !== null ? `${base}, limit in ~${formatDuration(f.secondsToLimit)}` : base;
}

function isWarning(r: Report, warnAtPercent: number): boolean {
  return r.items.some((i) => i.limit !== null && i.limit > 0 && (i.used / i.limit) * 100 >= warnAtPercent);
}

/**
 * The one-line summary injected into the agent's context; "" when there is nothing useful to say
 * (no item has a limit and no plan window exists, e.g. an API-key user with no budgets).
 */
export function formatBudgetLine(r: Report, warnAtPercent: number): string {
  const useful = r.items.some((i) => i.limit !== null || i.scope === 'five_hour' || i.scope === 'seven_day');
  if (!useful) return '';
  const segs = r.items.map((i) => (i.unit === 'percent' ? planSegment(i, r.generatedAt) : dollarSegment(i)));
  const prefix = isWarning(r, warnAtPercent) ? `${PREFIX}WARNING: ` : PREFIX;
  return (prefix + segs.join(' | ')).slice(0, MAX_CONTEXT_CHARS);
}
