import { z } from 'zod';
import type { Ledger } from './ledger.js';

export interface ParsedStatusline {
  sessionId: string | null;
  model: string | null;
  costUsd: number | null;
  fiveHour: { pct: number; resetsAt: number } | null;
  sevenDay: { pct: number; resetsAt: number } | null;
}

const nonEmpty = z.string().min(1).nullable().catch(null);
const nonNeg = z.number().finite().min(0).nullable().catch(null);
const model = z
  .union([z.string().min(1), z.object({ id: z.string().min(1) }).transform((m) => m.id), z.object({ display_name: z.string().min(1) }).transform((m) => m.display_name)])
  .nullable()
  .catch(null);
const windowSchema = z
  .object({ used_percentage: z.number().finite().min(0), resets_at: z.number().finite().min(0) })
  .transform((w) => ({ pct: w.used_percentage, resetsAt: w.resets_at }))
  .nullable()
  .catch(null);

// Permissive: unknown keys are ignored; any invalid field becomes null.
const schema = z.object({
  session_id: nonEmpty.default(null),
  model: model.default(null),
  cost: z.object({ total_cost_usd: nonNeg.default(null) }).catch({ total_cost_usd: null }).default({ total_cost_usd: null }),
  rate_limits: z
    .object({ five_hour: windowSchema.default(null), seven_day: windowSchema.default(null) })
    .catch({ five_hour: null, seven_day: null })
    .default({ five_hour: null, seven_day: null }),
});

/** Parse Claude Code statusline JSON. null = unusable input; never throws. */
export function parseStatusline(raw: string): ParsedStatusline | null {
  try {
    if (raw.trim() === '') return null;
    const r = schema.safeParse(JSON.parse(raw));
    if (!r.success) return null;
    const d = r.data;
    return {
      sessionId: d.session_id,
      model: d.model,
      costUsd: d.cost.total_cost_usd,
      fiveHour: d.rate_limits.five_hour,
      sevenDay: d.rate_limits.seven_day,
    };
  } catch {
    return null;
  }
}

/** Write up to two rows (plan-window, session-cost). Returns rows actually written. */
export function ingestStatusline(l: Ledger, p: ParsedStatusline, nowSec: number): number {
  const base = {
    ts: nowSec, agent: 'claude-code' as const, model: p.model, inputTokens: null, outputTokens: null,
  };
  let n = 0;
  if (p.fiveHour || p.sevenDay) {
    const ok = l.insert({
      ...base, kind: 'plan-window', sessionId: null, costUsd: null,
      fiveHourPct: p.fiveHour?.pct ?? null, fiveHourResetsAt: p.fiveHour?.resetsAt ?? null,
      sevenDayPct: p.sevenDay?.pct ?? null, sevenDayResetsAt: p.sevenDay?.resetsAt ?? null,
    });
    if (ok) n++;
  }
  if (p.sessionId !== null && p.costUsd !== null) {
    const ok = l.insert({
      ...base, kind: 'session-cost', sessionId: p.sessionId, costUsd: p.costUsd,
      fiveHourPct: null, fiveHourResetsAt: null, sevenDayPct: null, sevenDayResetsAt: null,
    });
    if (ok) n++;
  }
  return n;
}

/** e.g. "5h 42% · 7d 10% · $1.23"; "" if nothing known. */
export function compactLine(p: ParsedStatusline): string {
  const parts: string[] = [];
  if (p.fiveHour) parts.push(`5h ${Math.round(p.fiveHour.pct)}%`);
  if (p.sevenDay) parts.push(`7d ${Math.round(p.sevenDay.pct)}%`);
  if (p.costUsd !== null) parts.push(`$${p.costUsd.toFixed(2)}`);
  return parts.join(' · ');
}
