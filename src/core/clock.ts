/** Epoch seconds. AGENT_BUDGET_NOW wins (including "0"), else the wall clock. */
export function nowSec(env: NodeJS.ProcessEnv = process.env): number {
  const o = env.AGENT_BUDGET_NOW;
  if (o !== undefined) {
    const n = Number(o);
    if (Number.isFinite(n)) return Math.floor(n);
  }
  return Math.floor(Date.now() / 1000);
}
