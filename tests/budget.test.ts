import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SESSION_STALE_SEC, buildReport, findHardCapBreach, type Report } from '../src/core/budget.js';
import { DEFAULT_CONFIG, type Config } from '../src/core/config.js';
import { MIN_SAMPLES, MIN_SPAN_SEC } from '../src/core/forecast.js';
import { openLedger, type Ledger } from '../src/core/ledger.js';
import { seedCost, seedPlan, tmpDb } from './helpers.js';

beforeAll(() => { process.env.TZ = 'UTC'; });

const DAY_START = 1_700_006_400; // exactly 00:00 UTC
const NOW = DAY_START + 43_200; // noon
const RESET = NOW + 7200;

const open: Array<{ l: Ledger; cleanup(): void }> = [];
afterEach(() => { while (open.length) { const o = open.pop()!; o.l.close(); o.cleanup(); } });
function ledger(): Ledger {
  const d = tmpDb();
  const l = openLedger(d.path);
  open.push({ l, cleanup: d.cleanup });
  return l;
}
function cfg(over: Partial<Config> = {}): Config {
  return { ...structuredClone(DEFAULT_CONFIG), ...over };
}
const scopes = (r: Report): string[] => r.items.map((i) => `${i.agent}:${i.scope}`);

describe('buildReport', () => {
  it('claude subscriber: five_hour/seven_day items with unit percent, limit 100, remaining 58 for used 42', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [42, RESET], seven: [10, NOW + 400_000] });
    const r = buildReport(l, cfg(), NOW);
    expect(r.generatedAt).toBe(NOW);
    const five = r.items.find((i) => i.scope === 'five_hour')!;
    expect(five).toMatchObject({ agent: 'claude-code', unit: 'percent', used: 42, limit: 100, remaining: 58, resetsAt: RESET, hardCap: null });
    const seven = r.items.find((i) => i.scope === 'seven_day')!;
    expect(seven).toMatchObject({ unit: 'percent', used: 10, limit: 100, remaining: 90, resetsAt: NOW + 400_000 });
  });

  it('remaining is floored at 0 above 100%', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [104, RESET] });
    expect(buildReport(l, cfg(), NOW).items[0]!.remaining).toBe(0);
  });

  it('per-agent isolation: opencode session-cost rows never appear under claude-code and no combined item exists', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [42, RESET] });
    seedCost(l, NOW - 30, 'oc1', 2, 'opencode');
    const all = buildReport(l, cfg(), NOW);
    expect(scopes(all).sort()).toEqual(['claude-code:five_hour', 'opencode:daily', 'opencode:session']);
    const claude = buildReport(l, cfg(), NOW, { agent: 'claude-code' });
    expect(claude.items.length).toBeGreaterThan(0);
    expect(claude.items.every((i) => i.agent === 'claude-code')).toBe(true);
    expect(claude.items.some((i) => i.scope === 'session' || i.scope === 'daily')).toBe(false);
    const oc = buildReport(l, cfg(), NOW, { agent: 'opencode' });
    expect(oc.items.every((i) => i.agent === 'opencode')).toBe(true);
    expect(oc.items.some((i) => i.unit === 'percent')).toBe(false);
  });

  it('API-key user: session-cost rows and budgets.sessionUsd=5 give one session item in usd, remaining 3.5, no percent items', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 's1', 1.5);
    const r = buildReport(l, cfg({ budgets: { sessionUsd: 5 } }), NOW, { agent: 'claude-code', sessionId: 's1' });
    const sess = r.items.filter((i) => i.scope === 'session');
    expect(sess).toHaveLength(1);
    expect(sess[0]).toMatchObject({ unit: 'usd', used: 1.5, limit: 5, remaining: 3.5 });
    expect(r.items.some((i) => i.unit === 'percent')).toBe(false);
  });

  it('API-key user with no budgets: limit null, remaining null, forecast null (item still present)', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 's1', 1.5);
    const sess = buildReport(l, cfg(), NOW, { sessionId: 's1' }).items.find((i) => i.scope === 'session')!;
    expect(sess).toMatchObject({ used: 1.5, limit: null, remaining: null, forecast: null, hardCap: null });
  });

  it('a session item with hardCaps.sessionUsd set but no budgets.sessionUsd has limit null, hardCap 2, forecast null', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 's1', 1.5);
    const sess = buildReport(l, cfg({ hardCaps: { sessionUsd: 2 } }), NOW, { sessionId: 's1' }).items.find((i) => i.scope === 'session')!;
    expect(sess).toMatchObject({ limit: null, hardCap: 2, forecast: null });
  });

  it('session item: uses q.sessionId only when given; newest session only if fresher than SESSION_STALE_SEC', () => {
    const l = ledger();
    seedCost(l, NOW - 100, 'old', 9);
    seedCost(l, NOW - 50, 'new', 1);
    expect(buildReport(l, cfg(), NOW, { agent: 'claude-code' }).items.find((i) => i.scope === 'session')!.used).toBe(1);
    expect(buildReport(l, cfg(), NOW, { agent: 'claude-code', sessionId: 'old' }).items.find((i) => i.scope === 'session')!.used).toBe(9);
    // a brand-new session with no row yet must not inherit another session's cost
    expect(buildReport(l, cfg(), NOW, { agent: 'claude-code', sessionId: 'fresh' }).items.some((i) => i.scope === 'session')).toBe(false);
    // stale: newest session row older than SESSION_STALE_SEC
    const later = NOW + SESSION_STALE_SEC + 1000;
    expect(buildReport(l, cfg(), later, { agent: 'claude-code' }).items.some((i) => i.scope === 'session')).toBe(false);
  });

  it('daily item sums sessions since local midnight and uses budgets.dailyUsd', () => {
    const l = ledger();
    seedCost(l, DAY_START - 1000, 'a', 2); // yesterday's spend is the baseline, not today's
    seedCost(l, DAY_START + 100, 'a', 3);
    seedCost(l, DAY_START + 200, 'b', 1.5);
    const r = buildReport(l, cfg({ budgets: { dailyUsd: 10 }, hardCaps: { dailyUsd: 8 } }), NOW, { agent: 'claude-code' });
    const daily = r.items.find((i) => i.scope === 'daily')!;
    expect(daily).toMatchObject({ unit: 'usd', used: 2.5, limit: 10, remaining: 7.5, hardCap: 8 });
    expect(daily.forecast).not.toBeNull();
  });

  it('daily item is absent when there are no rows today', () => {
    const l = ledger();
    seedCost(l, DAY_START - 1000, 'a', 2);
    expect(buildReport(l, cfg(), NOW).items).toEqual([]);
  });

  it('window with resetsAt in the past is omitted and never breaches a cap even at 95% vs cap 90', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [95, NOW - 10] });
    const c = cfg({ hardCaps: { fiveHourPercent: 90 } });
    const r = buildReport(l, c, NOW);
    expect(r.items.some((i) => i.scope === 'five_hour')).toBe(false);
    expect(findHardCapBreach(r)).toBeNull();
  });

  it('a future-dated snapshot yields forecast.status clock-skew, not a throw', () => {
    const l = ledger();
    const step = Math.ceil(MIN_SPAN_SEC / (MIN_SAMPLES - 1)) + 50;
    for (let i = 0; i < MIN_SAMPLES; i++) seedPlan(l, NOW + 200 - (MIN_SAMPLES - 1 - i) * step, { five: [10 + i * 5, RESET] });
    const five = buildReport(l, cfg(), NOW).items.find((i) => i.scope === 'five_hour')!;
    expect(five.forecast!.status).toBe('clock-skew');
  });

  it('a single snapshot yields forecast.status insufficient-data but used/remaining are still reported', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [42, RESET] });
    const five = buildReport(l, cfg(), NOW).items[0]!;
    expect(five.forecast!.status).toBe('insufficient-data');
    expect(five).toMatchObject({ used: 42, remaining: 58 });
  });

  it('feeds the window series to the forecast', () => {
    const l = ledger();
    for (const [ts, pct] of [[NOW - 1200, 10], [NOW - 600, 20], [NOW, 30]] as const) seedPlan(l, ts, { five: [pct, RESET] });
    const f = buildReport(l, cfg(), NOW).items[0]!.forecast!;
    expect(f).toMatchObject({ status: 'ok', current: 30, burnPerHour: 60, secondsToLimit: 4200, hitsBeforeReset: true });
  });

  it('ignores a plan window whose resets_at differs from the current one (other window rows)', () => {
    const l = ledger();
    for (const [ts, pct] of [[NOW - 1800, 90], [NOW - 1200, 95]] as const) seedPlan(l, ts, { five: [pct, NOW - 20_000 + 18_000 - 5000] });
    for (const [ts, pct] of [[NOW - 1200, 10], [NOW - 600, 20], [NOW, 30]] as const) seedPlan(l, ts, { five: [pct, RESET] });
    expect(buildReport(l, cfg(), NOW).items[0]!.forecast!.burnPerHour).toBe(60);
  });

  it('session forecast only when a session limit is set', () => {
    const l = ledger();
    for (const [ts, c] of [[NOW - 1200, 1], [NOW - 600, 2], [NOW, 3]] as const) seedCost(l, ts, 's1', c);
    const withLimit = buildReport(l, cfg({ budgets: { sessionUsd: 10 } }), NOW, { sessionId: 's1' }).items.find((i) => i.scope === 'session')!;
    expect(withLimit.forecast).toMatchObject({ status: 'ok', current: 3, burnPerHour: 6 });
    const without = buildReport(l, cfg(), NOW, { sessionId: 's1' }).items.find((i) => i.scope === 'session')!;
    expect(without.forecast).toBeNull();
  });

  it('empty ledger -> no items', () => {
    expect(buildReport(ledger(), cfg(), NOW).items).toEqual([]);
  });
});

describe('findHardCapBreach', () => {
  it('null when hardCaps is empty even at 99%', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [99, RESET], seven: [99, NOW + 400_000] });
    seedCost(l, NOW - 60, 's1', 99);
    expect(findHardCapBreach(buildReport(l, cfg(), NOW, { sessionId: 's1' }))).toBeNull();
  });

  it('five_hour 92 vs fiveHourPercent 90 -> message contains "5h"', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [92, RESET] });
    const b = findHardCapBreach(buildReport(l, cfg({ hardCaps: { fiveHourPercent: 90 } }), NOW));
    expect(b).toMatchObject({ agent: 'claude-code', scope: 'five_hour', unit: 'percent', used: 92, cap: 90 });
    expect(b!.message).toContain('5h');
  });

  it('seven_day breach names 7d; below cap does not breach', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [10, RESET], seven: [95, NOW + 400_000] });
    expect(findHardCapBreach(buildReport(l, cfg({ hardCaps: { sevenDayPercent: 90 } }), NOW))!.message).toContain('7d');
    expect(findHardCapBreach(buildReport(l, cfg({ hardCaps: { sevenDayPercent: 96, fiveHourPercent: 11 } }), NOW))).toBeNull();
  });

  it('session $5.00 vs sessionUsd cap 5 -> breach (>=)', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 's1', 5);
    const b = findHardCapBreach(buildReport(l, cfg({ hardCaps: { sessionUsd: 5 } }), NOW, { sessionId: 's1' }));
    expect(b).toMatchObject({ scope: 'session', unit: 'usd', used: 5, cap: 5 });
    expect(b!.message).toContain('$5.00');
  });

  it('daily breach', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 's1', 12);
    const b = findHardCapBreach(buildReport(l, cfg({ hardCaps: { dailyUsd: 10 } }), NOW));
    expect(b).toMatchObject({ scope: 'daily', cap: 10 });
  });
});

describe('asOf (freshness)', () => {
  it('is the ts of the newest snapshot behind each item', () => {
    const l = ledger();
    seedPlan(l, NOW - 600, { five: [30, RESET] });
    seedPlan(l, NOW - 120, { five: [42, RESET] });
    seedCost(l, NOW - 90, 's1', 1, 'opencode');
    seedCost(l, NOW - 45, 's1', 1.5, 'opencode');
    const items = buildReport(l, cfg(), NOW).items;
    expect(items.find((i) => i.agent === 'claude-code' && i.scope === 'five_hour')!.asOf).toBe(NOW - 120);
    expect(items.find((i) => i.agent === 'opencode' && i.scope === 'session')!.asOf).toBe(NOW - 45);
    expect(items.find((i) => i.agent === 'opencode' && i.scope === 'daily')!.asOf).toBe(NOW - 45);
  });
});
