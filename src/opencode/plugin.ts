import { fileURLToPath } from 'node:url';
import { Plugin } from '@opencode/plugin';
import type { Context } from '@opencode/plugin/promise/plugin';
import { budgetLine, capBreach, createSnapshotWriter, spawnRunner, type Run } from './bridge.js';
import { UsageAccumulator } from './usage.js';

/**
 * OpenCode adapter (pinned @opencode/plugin@2.5.1). Thin by design: every effect goes through the
 * agent-budget CLI contract (see bridge.ts); nothing here may import from src/core. Every hook fails open.
 */
export interface Handle { idle(): Promise<void>; stop(): void }

const MAX_MODELS = 1000;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;

async function swallow(p: Promise<unknown> | undefined): Promise<void> {
  try { await p; } catch { /* fail open */ }
}

async function consume(ctx: Context, onEvent: (ev: unknown) => void, signal: AbortSignal): Promise<void> {
  try {
    // No `types` filter on purpose: in @opencode/plugin@2.5.1 `session.usage.recorded` is NOT in the subscribable
    // event union nor the `types` enum (it is only in the durable session-log union), so naming it in a filter could
    // be rejected and kill the subscription. We narrow on `ev.type` in code (UsageAccumulator) and only act on the
    // two cost-bearing types, so streaming deltas cost one cheap in-memory check and never a spawn.
    // UNVERIFIED: whether `usage.recorded` is delivered on this stream at all (live check pending).
    for await (const ev of ctx.event.subscribe({ signal })) onEvent(ev as unknown);
  } catch {
    // stream ended or failed: stop quietly, never break OpenCode
  }
}

/** Wire the hooks and the event stream onto `ctx`, talking to the CLI only through `run`. */
export async function setupBudget(ctx: Context, run: Run): Promise<Handle> {
  const acc = new UsageAccumulator();
  const writer = createSnapshotWriter(run);
  const models = new Map<string, string>();
  const abort = new AbortController();

  // KNOWN LIMITATION (v1, plan-mandated): `forecast --agent opencode` has no `--session`, so the CLI reports the
  // NEWEST OpenCode session-cost row from ANY session (core/budget.ts sessionRow). With parallel OpenCode
  // sessions the line below can show another session's cost. A `--session` flag for `forecast` is planned for v1.1.
  await swallow(ctx.session.hook('context', async (input) => {
    try {
      if (input.model?.id) {
        if (models.size >= MAX_MODELS) models.clear();
        models.set(String(input.sessionID), String(input.model.id));
      }
      const line = await budgetLine(run);
      if (line) input.system.push({ type: 'text', text: line });
    } catch { /* fail open */ }
  }));

  // Same limitation: with parallel sessions, a hardCaps.sessionUsd breach in session B also throws for session A's
  // tool calls. Detection of a newly set/reached cap can lag up to ~15 s (empty result is cached, see capBreach).
  await swallow(ctx.tool.hook('execute.before', async () => {
    const msg = await capBreach(run); // null on any failure
    if (msg !== null) throw new Error(msg); // the ONLY throw: an explicit hard cap is breached
  }));

  void consume(ctx, (ev) => {
    try {
      const sid = isObj(ev) && isObj(ev.data) ? String(ev.data.sessionID) : '';
      const u = acc.add(ev, models.get(sid) ?? null);
      if (u) writer.push(u);
    } catch { /* fail open */ }
  }, abort.signal);

  return { idle: () => writer.idle(), stop: () => abort.abort() };
}

/** `agent-budget` CLI next to this bundle (dist/plugin.js -> dist/cli.js). */
const CLI_PATH = fileURLToPath(new URL('./cli.js', import.meta.url));

export default Plugin.define({
  id: 'agent-budget',
  setup: async (ctx) => {
    const h = await setupBudget(ctx, spawnRunner(CLI_PATH));
    return () => h.stop();
  },
});
