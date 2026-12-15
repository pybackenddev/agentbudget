import type { BudgetItem, Report } from './budget.js';
import { MIN_SAMPLES, MIN_SPAN_SEC } from './forecast.js';
import { BIN_NAME } from '../meta.js';

export const MAX_CONTEXT_CHARS = 10000;
const PREFIX = `[${BIN_NAME}] `;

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

export const NO_DATA_TEXT = 'No data yet. Run init, then use Claude Code for a few minutes.';
const TABLE_HEADERS = ['AGENT', 'SCOPE', 'USED', 'LIMIT', 'REMAINING', 'FORECAST'] as const;
const TABLE_LEGEND = 'Percent rows are plan-window usage, $ rows are estimated cost. Agents are reported separately, never summed.';

/** A finite number in the item's unit ("30%", "$1.50"); "-" for null or anything non-finite. */
function amount(n: number | null, unit: BudgetItem['unit']): string {
  if (n === null || !Number.isFinite(n)) return '-';
  return unit === 'usd' ? usd(n) : `${+n.toFixed(1)}%`;
}

function insufficientText(): string {
  return `insufficient-data (need ${MIN_SAMPLES} samples over ${MIN_SPAN_SEC / 60} min)`;
}

function forecastText(i: BudgetItem): string {
  const f = i.forecast;
  if (!f) return i.limit === null ? 'no budget set' : 'n/a';
  const eta = f.secondsToLimit !== null && Number.isFinite(f.secondsToLimit) ? formatDuration(f.secondsToLimit) : null;
  switch (f.status) {
    case 'ok':
      if (eta === null) return 'n/a';
      return f.hitsBeforeReset === false ? `limit in ~${eta} (after reset)` : `limit in ~${eta}`;
    case 'no-burn': return 'no burn';
    case 'insufficient-data': return insufficientText();
    case 'stale': return 'stale (no recent snapshots)';
    case 'expired': return 'window expired';
    case 'clock-skew': return 'clock skew (unreliable)';
    case 'at-limit': return 'at limit';
  }
}

function freshnessLines(r: Report): string[] {
  const asOf = new Map<string, number | null>();
  for (const i of r.items) {
    const cur = asOf.get(i.agent) ?? null;
    asOf.set(i.agent, i.asOf !== null && (cur === null || i.asOf > cur) ? i.asOf : cur);
  }
  return [...asOf].map(([agent, ts]) => `${agent}: ${ts === null ? 'data age unknown' : `data as of ${formatDuration(r.generatedAt - ts)} ago`}`);
}

/**
 * Fixed-width table, one row per budget item (AGENT SCOPE USED LIMIT REMAINING FORECAST), then the per-agent
 * data age and a units legend. Values keep their own unit; nothing is summed across agents or units.
 */
export function formatForecastTable(r: Report): string {
  if (r.items.length === 0) {
    if (r.lastDataTs === undefined || r.lastDataTs === null) return NO_DATA_TEXT;
    return `No active plan windows or sessions (last data ${formatDuration(r.generatedAt - r.lastDataTs)} ago).`;
  }
  const rows: string[][] = r.items.map((i) => [
    i.agent, i.scope, amount(i.used, i.unit), amount(i.limit, i.unit), amount(i.remaining, i.unit), forecastText(i),
  ]);
  const all = [[...TABLE_HEADERS] as string[], ...rows];
  const widths = TABLE_HEADERS.map((_, c) => Math.max(...all.map((row) => row[c]!.length)));
  const lines = all.map((row) => row.map((cell, c) => cell.padEnd(widths[c]!)).join('  ').trimEnd());
  return [...lines, '', ...freshnessLines(r), TABLE_LEGEND].join('\n');
}
