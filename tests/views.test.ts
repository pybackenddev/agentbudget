import { afterEach, describe, expect, it } from 'vitest';
import { buildReport, type BudgetItem, type Report } from '../src/core/budget.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { openLedger, type Ledger } from '../src/core/ledger.js';
import { forecastView } from '../src/core/views.js';
import { seedPlan, tmpDb } from './helpers.js';

const open: Array<{ l: Ledger; cleanup(): void }> = [];
afterEach(() => { while (open.length) { const o = open.pop()!; o.l.close(); o.cleanup(); } });

function item(over: Partial<BudgetItem>): BudgetItem {
  return {
    agent: 'claude-code', scope: 'session', unit: 'usd', used: 1, limit: null, remaining: null,
    resetsAt: null, hardCap: null, forecast: null, asOf: null, ...over,
  };
}
const report = (items: BudgetItem[]): Report => ({ generatedAt: 1200, items });

describe('forecastView', () => {
  it('omits a session item with no limit and no hardCap, and keeps five_hour with status "insufficient-data" (not omitted, not NaN)', () => {
    const l = openLedger(tmpDb().path);
    open.push({ l, cleanup: () => {} });
    seedPlan(l, 1200, { five: [42, 8400] });
    const five = buildReport(l, DEFAULT_CONFIG, 1200).items[0]!;
    const v = forecastView(report([item({ scope: 'session' }), five]));
    expect(v.agents).toHaveLength(1);
    expect(v.agents[0]!.forecasts).toHaveLength(1);
    const f = v.agents[0]!.forecasts[0]!;
    expect(f).toMatchObject({ scope: 'five_hour', status: 'insufficient-data', used: 42, current: 42, limit: 100 });
    for (const x of [f.current, f.burnPerHour, f.secondsToLimit, f.used]) expect(Number.isNaN(x)).toBe(false);
  });

  it('a session item with hardCap but forecast null is kept: {status:"insufficient-data", used, current: used, limit: null, hardCap}', () => {
    const v = forecastView(report([item({ scope: 'session', used: 1.5, hardCap: 2 })]));
    expect(v.agents[0]!.forecasts[0]).toEqual({
      scope: 'session', unit: 'usd', status: 'insufficient-data', used: 1.5, current: 1.5, limit: null, hardCap: 2,
      burnPerHour: null, secondsToLimit: null, hitsBeforeReset: null,
    });
  });

  it('every item carries used and hardCap; empty report -> agents: []', () => {
    expect(forecastView(report([])).agents).toEqual([]);
    expect(forecastView({ generatedAt: 5, items: [] }).generatedAt).toBe(5);
    const v = forecastView(report([
      item({ scope: 'session', used: 0, hardCap: 3 }),
      item({ scope: 'daily', used: 2, hardCap: 0.5 }),
    ]));
    for (const f of v.agents[0]!.forecasts) {
      expect(f).toHaveProperty('used');
      expect(f).toHaveProperty('hardCap');
    }
  });

  it('groups by agent', () => {
    const v = forecastView(report([item({ hardCap: 1 }), item({ agent: 'opencode', hardCap: 1 }), item({ scope: 'daily', hardCap: 1 })]));
    expect(v.agents.map((a) => [a.agent, a.forecasts.length])).toEqual([['claude-code', 2], ['opencode', 1]]);
  });

  it('a populated five_hour item (3 seeded points) equals the documented shape', () => {
    const l = openLedger(tmpDb().path);
    open.push({ l, cleanup: () => {} });
    for (const [ts, pct] of [[0, 10], [600, 20], [1200, 30]] as const) seedPlan(l, ts, { five: [pct, 8400] });
    const v = forecastView(buildReport(l, DEFAULT_CONFIG, 1200));
    expect(v.agents[0]!.forecasts[0]).toEqual({
      scope: 'five_hour', unit: 'percent', status: 'ok', used: 30, current: 30, limit: 100, hardCap: null,
      burnPerHour: 60, secondsToLimit: 4200, hitsBeforeReset: true,
    });
  });
});
