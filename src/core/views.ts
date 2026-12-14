import type { Agent } from './types.js';
import type { BudgetItem, Report, Scope, Unit } from './budget.js';
import type { ForecastStatus } from './forecast.js';

/** The stable `forecast --json` / MCP schema. */
export interface ForecastItemView {
  scope: Scope;
  unit: Unit;
  status: ForecastStatus;
  used: number;
  current: number | null;
  limit: number | null;
  hardCap: number | null;
  burnPerHour: number | null;
  secondsToLimit: number | null;
  hitsBeforeReset: boolean | null;
}
export interface ForecastView { generatedAt: number; agents: Array<{ agent: Agent; forecasts: ForecastItemView[] }> }

function toView(i: BudgetItem): ForecastItemView {
  const f = i.forecast;
  if (!f) {
    return {
      scope: i.scope, unit: i.unit, status: 'insufficient-data', used: i.used, current: i.used, limit: null,
      hardCap: i.hardCap, burnPerHour: null, secondsToLimit: null, hitsBeforeReset: null,
    };
  }
  return {
    scope: i.scope, unit: i.unit, status: f.status, used: i.used, current: f.current, limit: f.limit,
    hardCap: i.hardCap, burnPerHour: f.burnPerHour, secondsToLimit: f.secondsToLimit, hitsBeforeReset: f.hitsBeforeReset,
  };
}

/** Group a report by agent, keeping items that have a forecast or a hard cap. */
export function forecastView(r: Report): ForecastView {
  const byAgent = new Map<Agent, ForecastItemView[]>();
  for (const i of r.items) {
    if (!i.forecast && i.hardCap === null) continue;
    const list = byAgent.get(i.agent) ?? [];
    list.push(toView(i));
    byAgent.set(i.agent, list);
  }
  return { generatedAt: r.generatedAt, agents: [...byAgent].map(([agent, forecasts]) => ({ agent, forecasts })) };
}
