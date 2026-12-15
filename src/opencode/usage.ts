import type { OcUsage } from './bridge.js';

/** Event types whose `data.cost` / `data.tokens` are summed. NEVER add `session.usage.updated` (semantics unverified). */
export const COST_EVENT_TYPES = ['session.step.ended', 'session.usage.recorded'] as const;

const MAX_SEEN_IDS = 10_000;

interface Totals { cost: number; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const fin = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Per-session running totals of OpenCode spend, built by summing the increments carried by
 * `session.step.ended` and `session.usage.recorded`, de-duplicated by the event's top-level `id`.
 *
 * The result is a CUMULATIVE per-session total because that is what `agent-budget snapshot --cost`
 * stores for kind `session-cost` (the ledger, session item and daily series all treat `cost_usd` as the
 * session total so far and derive deltas themselves).
 *
 * UNVERIFIED (pending a live priced session, see docs/spike/2026-12-14-findings.md): that these two event
 * streams add up to the true session spend (no overlap, no gap), and that the units are USD. The total also
 * restarts from 0 when the plugin process restarts mid-session.
 */
export class UsageAccumulator {
  private readonly totals = new Map<string, Totals>();
  private readonly seen = new Set<string>();

  /** Add one raw event. Returns the session's new running total, or null if ignored (wrong type, malformed, duplicate id). */
  add(ev: unknown, model: string | null = null): OcUsage | null {
    if (!isObj(ev) || typeof ev.id !== 'string' || !COST_EVENT_TYPES.includes(ev.type as never)) return null;
    const d = ev.data;
    if (!isObj(d) || typeof d.sessionID !== 'string' || d.sessionID === '' || !isObj(d.tokens) || !isObj(d.tokens.cache)) return null;
    const t = d.tokens as Record<string, unknown>;
    const cache = d.tokens.cache as Record<string, unknown>;
    const parts = [fin(d.cost), fin(t.input), fin(t.output), fin(t.reasoning), fin(cache.read), fin(cache.write)];
    if (parts.some((p) => p === null) || this.seen.has(ev.id)) return null;
    const [cost, input, output, reasoning, cacheRead, cacheWrite] = parts as number[];
    this.remember(ev.id);
    const cur = this.totals.get(d.sessionID) ?? { cost: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
    cur.cost += cost!; cur.input += input!; cur.output += output!;
    cur.reasoning += reasoning!; cur.cacheRead += cacheRead!; cur.cacheWrite += cacheWrite!;
    this.totals.set(d.sessionID, cur);
    // Ledger columns: input = prompt side (fresh + cache read + cache write), output = output + reasoning.
    return {
      sessionId: d.sessionID, model, costUsd: cur.cost,
      inputTokens: cur.input + cur.cacheRead + cur.cacheWrite, outputTokens: cur.output + cur.reasoning,
    };
  }

  private remember(id: string): void {
    this.seen.add(id);
    if (this.seen.size > MAX_SEEN_IDS) this.seen.delete(this.seen.values().next().value as string);
  }
}
