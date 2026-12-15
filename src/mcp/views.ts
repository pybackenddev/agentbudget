import type { BudgetItem, Report, Scope, Unit } from '../core/budget.js';
import { newestAsOf } from '../core/views.js';
import type { Agent } from '../core/types.js';

export { forecastView, type ForecastView } from '../core/views.js';

export interface RemainingView {
  generatedAt: number;
  note: string;
  agents: Array<{
    agent: Agent;
    /** ts (epoch seconds) of the newest snapshot behind this agent's budgets; compare with generatedAt. */
    asOf: number | null;
    budgets: Array<{ scope: Scope; unit: Unit; used: number; limit: number | null; remaining: number | null; resetsAt: number | null }>;
  }>;
}

export const REMAINING_NOTE = 'Budgets are per agent and per unit; they are not a combined plan limit. Cost figures are estimates.';

/** Group a report by agent (first-seen order). Never sums across agents or units. */
export function remainingView(r: Report): RemainingView {
  const byAgent = new Map<Agent, BudgetItem[]>();
  for (const i of r.items) byAgent.set(i.agent, [...(byAgent.get(i.agent) ?? []), i]);
  return {
    generatedAt: r.generatedAt,
    note: REMAINING_NOTE,
    agents: [...byAgent].map(([agent, items]) => ({
      agent,
      asOf: newestAsOf(items),
      budgets: items.map((i) => ({ scope: i.scope, unit: i.unit, used: i.used, limit: i.limit, remaining: i.remaining, resetsAt: i.resetsAt })),
    })),
  };
}
