import { describe, expect, it } from 'vitest';
import type { BudgetItem, Report } from '../src/core/budget.js';
import { MAX_CONTEXT_CHARS, NO_DATA_TEXT, formatBudgetLine, formatDuration, formatForecastTable } from '../src/core/format.js';
import type { Forecast } from '../src/core/forecast.js';

const NOW = 1_000_000;

function item(over: Partial<BudgetItem>): BudgetItem {
  return {
    agent: 'claude-code', scope: 'session', unit: 'usd', used: 0, limit: null, remaining: null,
    resetsAt: null, hardCap: null, forecast: null, asOf: null, ...over,
  };
}
const five = (used: number, over: Partial<BudgetItem> = {}): BudgetItem =>
  item({ scope: 'five_hour', unit: 'percent', used, limit: 100, remaining: 100 - used, resetsAt: NOW + 7800, ...over });
const session = (over: Partial<BudgetItem> = {}): BudgetItem => item({ scope: 'session', used: 1.23, limit: 5, remaining: 3.77, ...over });
const report = (items: BudgetItem[]): Report => ({ generatedAt: NOW, items });

describe('formatDuration', () => {
  it.each([[7800, '2h10m'], [2700, '45m'], [30, '<1m'], [360000, '4d4h'], [0, '<1m'], [-5, '<1m'], [7200, '2h0m'], [90000, '1d1h']])('%i -> %s', (s, out) => {
    expect(formatDuration(s)).toBe(out);
  });
});

describe('formatBudgetLine', () => {
  it('renders plan window and session segments exactly', () => {
    expect(formatBudgetLine(report([five(42), session()]), 80)).toBe(
      '[agent-budget] 5h: 42% used, resets in 2h10m | session: $1.23 of $5.00',
    );
  });

  it('renders 7d and today segments', () => {
    const r = report([
      five(42),
      item({ scope: 'seven_day', unit: 'percent', used: 10, limit: 100, remaining: 90, resetsAt: NOW + 360000 }),
      item({ scope: 'daily', used: 4.1, limit: 10, remaining: 5.9 }),
    ]);
    expect(formatBudgetLine(r, 80)).toBe(
      '[agent-budget] 5h: 42% used, resets in 2h10m | 7d: 10% used, resets in 4d4h | today: $4.10 of $10.00',
    );
  });

  it('warns at warnAtPercent', () => {
    expect(formatBudgetLine(report([five(85), session()]), 80).startsWith('[agent-budget] WARNING: ')).toBe(true);
    expect(formatBudgetLine(report([five(79), session()]), 80).startsWith('[agent-budget] 5h')).toBe(true);
    expect(formatBudgetLine(report([five(80)]), 80)).toContain('WARNING');
  });

  it('warns on a dollar budget over warnAtPercent', () => {
    expect(formatBudgetLine(report([five(10), session({ used: 4.5 })]), 80)).toContain('WARNING');
  });

  it('empty report -> ""', () => {
    expect(formatBudgetLine(report([]), 80)).toBe('');
  });

  it('session-only report with limit null on every item -> ""; adding a five_hour item shows the dollar figure', () => {
    const s = session({ limit: null, remaining: null });
    expect(formatBudgetLine(report([s]), 80)).toBe('');
    expect(formatBudgetLine(report([item({ scope: 'daily', used: 3 }), s]), 80)).toBe('');
    expect(formatBudgetLine(report([five(42), s]), 80)).toBe(
      '[agent-budget] 5h: 42% used, resets in 2h10m | session: $1.23',
    );
    expect(formatBudgetLine(report([five(42), item({ scope: 'daily', used: 4.1 })]), 80)).toContain('today: $4.10');
  });

  it('appends the limit ETA only for an ok forecast that hits before reset', () => {
    const f = (over: Partial<Forecast>): Forecast => ({
      status: 'ok', current: 42, limit: 100, burnPerHour: 50, secondsToLimit: 4200, hitsBeforeReset: true, ...over,
    });
    expect(formatBudgetLine(report([five(42, { forecast: f({}) })]), 80)).toBe(
      '[agent-budget] 5h: 42% used, resets in 2h10m, limit in ~1h10m',
    );
    expect(formatBudgetLine(report([five(42, { forecast: f({ hitsBeforeReset: false }) })]), 80)).not.toContain('limit in');
    expect(formatBudgetLine(report([five(42, { forecast: f({ status: 'stale' }) })]), 80)).not.toContain('limit in');
  });

  it('cuts a line over MAX_CONTEXT_CHARS to exactly that many chars (non-vacuous)', () => {
    const items = Array.from({ length: 700 }, () => five(42));
    const full = items.map(() => '5h: 42% used, resets in 2h10m').join(' | ');
    expect(full.length + 15).toBeGreaterThan(MAX_CONTEXT_CHARS * 2);
    const line = formatBudgetLine(report(items), 80);
    expect(MAX_CONTEXT_CHARS).toBe(10000);
    expect(line).toHaveLength(10000);
    expect(line.startsWith('[agent-budget] ')).toBe(true);
  });
});

describe('formatForecastTable empty states', () => {
  it('a truly empty ledger keeps the "No data yet" message', () => {
    expect(formatForecastTable({ generatedAt: NOW, items: [], lastDataTs: null })).toBe(NO_DATA_TEXT);
    expect(formatForecastTable({ generatedAt: NOW, items: [] })).toBe(NO_DATA_TEXT);
  });

  it('only expired/inactive data says so honestly, with the age of the last data', () => {
    const out = formatForecastTable({ generatedAt: NOW, items: [], lastDataTs: NOW - 7800 });
    expect(out).toBe('No active plan windows or sessions (last data 2h10m ago).');
    expect(out).not.toContain('No data yet');
  });
});
