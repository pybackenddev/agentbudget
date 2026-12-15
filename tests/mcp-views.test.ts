import { describe, expect, it } from 'vitest';
import type { BudgetItem, Report } from '../src/core/budget.js';
import { forecastView as coreForecastView } from '../src/core/views.js';
import { forecastView, remainingView } from '../src/mcp/views.js';

function item(o: Partial<BudgetItem> & Pick<BudgetItem, 'agent' | 'scope' | 'unit'>): BudgetItem {
  return { used: 0, limit: null, remaining: null, resetsAt: null, hardCap: null, forecast: null, asOf: null, ...o };
}

const REPORT: Report = {
  generatedAt: 1000,
  items: [
    item({ agent: 'claude-code', scope: 'five_hour', unit: 'percent', used: 42, limit: 100, remaining: 58, resetsAt: 5000, hardCap: 90, asOf: 900 }),
    item({ agent: 'claude-code', scope: 'daily', unit: 'usd', used: 2, limit: 10, remaining: 8, resetsAt: 9000, asOf: 950 }),
    item({ agent: 'opencode', scope: 'session', unit: 'usd', used: 1.5, limit: 5, remaining: 3.5, asOf: 400 }),
  ],
};

describe('remainingView', () => {
  it('groups claude-code and opencode into separate entries and has no top-level total/combined field', () => {
    const v = remainingView(REPORT);
    expect(Object.keys(v).sort()).toEqual(['agents', 'generatedAt', 'note']);
    expect(Object.keys(v.agents[0]!).sort()).toEqual(['agent', 'asOf', 'budgets']);
    expect(v.agents.map((a) => a.agent)).toEqual(['claude-code', 'opencode']);
    expect(v.agents[0]!.budgets).toHaveLength(2);
    expect(v.agents[1]!.budgets).toHaveLength(1);
    expect(v.note).toBe('Budgets are per agent and per unit; they are not a combined plan limit. Cost figures are estimates.');
  });

  it('each budget carries unit: five_hour is "percent", session and daily are "usd"', () => {
    const b = remainingView(REPORT).agents.flatMap((a) => a.budgets);
    expect(b.map((x) => [x.scope, x.unit])).toEqual([['five_hour', 'percent'], ['daily', 'usd'], ['session', 'usd']]);
    expect(Object.keys(b[0]!).sort()).toEqual(['limit', 'remaining', 'resetsAt', 'scope', 'unit', 'used']);
    expect(b[0]).toEqual({ scope: 'five_hour', unit: 'percent', used: 42, limit: 100, remaining: 58, resetsAt: 5000 });
  });

  it('opencode-only report → agents length 1, agent "opencode", no percent scopes', () => {
    const v = remainingView({ generatedAt: 1, items: REPORT.items.filter((i) => i.agent === 'opencode') });
    expect(v.agents).toHaveLength(1);
    expect(v.agents[0]!.agent).toBe('opencode');
    expect(v.agents[0]!.budgets.some((b) => b.unit === 'percent')).toBe(false);
  });

  it('asOf is the newest snapshot ts per agent, independent across agents, and null when unknown', () => {
    const v = remainingView(REPORT);
    expect(v.agents.map((a) => [a.agent, a.asOf])).toEqual([['claude-code', 950], ['opencode', 400]]);
    const unknown = remainingView({ generatedAt: 1, items: [item({ agent: 'opencode', scope: 'session', unit: 'usd' })] });
    expect(unknown.agents[0]!.asOf).toBeNull();
  });

  it('forecastView carries the same per-agent asOf', () => {
    const v = forecastView(REPORT);
    expect(v.agents.map((a) => [a.agent, a.asOf])).toEqual([['claude-code', 900]]);
  });

  it('empty report → agents: [] and the note string is still present', () => {
    const v = remainingView({ generatedAt: 7, items: [] });
    expect(v.agents).toEqual([]);
    expect(v.generatedAt).toBe(7);
    expect(v.note).toContain('not a combined plan limit');
  });
});

describe('mcp/views', () => {
  it('re-exports the same forecastView function as core/views', () => {
    expect(forecastView).toBe(coreForecastView);
  });
});
