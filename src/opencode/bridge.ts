import { spawn } from 'node:child_process';

/** Runs `agent-budget <args>`; the plugin talks to the package ONLY through this CLI contract. */
export type Run = (args: string[]) => Promise<{ code: number; stdout: string }>;
export interface OcUsage { sessionId: string; model: string | null; costUsd: number; inputTokens: number | null; outputTokens: number | null }

export const RUN_TIMEOUT_MS = 2000;
export const LINE_TTL_MS = 5000;
export const CAP_TTL_MS = 2000;

/**
 * Default runner: `node <cli> <args>` with a 2 s timeout. stdio is piped (never inherited, so nothing reaches
 * OpenCode's TUI), the env passes through (AGENT_BUDGET_* overrides work), and a timed-out child is killed.
 * Resolves (never rejects) with code -1 on spawn error or timeout.
 */
export function spawnRunner(cliPath: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = RUN_TIMEOUT_MS): Run {
  return (args) => new Promise((resolve) => {
    let stdout = '';
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    const child = spawn(process.execPath, [cliPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(-1); }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr.on('data', () => { /* drained and discarded */ });
    child.on('error', () => finish(-1));
    child.on('close', (code) => finish(code ?? -1));
  });
}

function snapshotArgs(u: OcUsage): string[] {
  const a = ['snapshot', '--agent', 'opencode', '--session', u.sessionId, '--cost', String(Number(u.costUsd.toFixed(10)))];
  if (u.inputTokens !== null) a.push('--input-tokens', String(Math.round(u.inputTokens)));
  if (u.outputTokens !== null) a.push('--output-tokens', String(Math.round(u.outputTokens)));
  if (u.model) a.push('--model', u.model);
  return a;
}

/** `snapshot --cost` is the CUMULATIVE session total (what the ledger stores for session-cost). Never rejects. */
export async function writeSnapshot(run: Run, u: OcUsage): Promise<void> {
  try {
    await run(snapshotArgs(u));
  } catch {
    // fail open: a broken CLI must never affect OpenCode
  }
}

/**
 * Serialises snapshot writes (at most one spawned process at a time) and coalesces them: while a write is in
 * flight only the newest total per session is kept, so a burst of events costs at most two spawns per session.
 */
export function createSnapshotWriter(run: Run): { push(u: OcUsage): void; idle(): Promise<void> } {
  const pending = new Map<string, OcUsage>();
  let draining: Promise<void> | null = null;
  const drain = async (): Promise<void> => {
    for (let next = pending.entries().next(); !next.done; next = pending.entries().next()) {
      const [key, u] = next.value;
      pending.delete(key);
      await writeSnapshot(run, u);
    }
    draining = null;
  };
  return {
    push(u) {
      pending.set(u.sessionId, u);
      draining ??= drain();
    },
    idle: async () => { while (draining) await draining; },
  };
}

interface Cached { at: number; value: Promise<unknown> }
const caches = new WeakMap<Run, Map<string, Cached>>();

/** Per-runner TTL cache that also shares one in-flight call between concurrent callers. */
function cached<T>(run: Run, key: string, ttlMs: number, now: number, make: () => Promise<T>): Promise<T> {
  const m = caches.get(run) ?? new Map<string, Cached>();
  caches.set(run, m);
  const hit = m.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = make();
  m.set(key, { at: now, value });
  return value;
}

async function lineOnce(run: Run): Promise<string> {
  try {
    const r = await run(['forecast', '--agent', 'opencode', '--line']);
    return r.code === 0 ? r.stdout.trim() : '';
  } catch {
    return '';
  }
}

/** The context line, "" on any failure or when there is nothing to say. Cached 5 s per runner. */
export function budgetLine(run: Run, now: () => number = Date.now): Promise<string> {
  return cached(run, 'line', LINE_TTL_MS, now(), () => lineOnce(run));
}

const SCOPE: Record<string, string> = { five_hour: '5h', seven_day: '7d', session: 'session', daily: 'daily' };
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function breachMessage(agent: string, scope: string, unit: unknown, used: number, cap: number): string {
  const f = (n: number): string => (unit === 'usd' ? `$${n.toFixed(2)}` : `${Math.round(n)}%`);
  return `agent-budget: ${agent} ${SCOPE[scope] ?? scope} hard cap reached (${f(used)} used, cap ${f(cap)})`;
}

function findBreach(json: unknown): string | null {
  const agents = (json as { agents?: unknown })?.agents;
  if (!Array.isArray(agents)) return null;
  for (const a of agents as Array<{ agent?: unknown; forecasts?: unknown }>) {
    if (!Array.isArray(a?.forecasts)) continue;
    for (const i of a.forecasts as Array<Record<string, unknown>>) {
      if (num(i?.hardCap) && num(i.used) && i.used >= i.hardCap) {
        return breachMessage(String(a.agent ?? 'opencode'), String(i.scope), i.unit, i.used, i.hardCap);
      }
    }
  }
  return null;
}

async function capOnce(run: Run): Promise<string | null> {
  try {
    const r = await run(['forecast', '--agent', 'opencode', '--json']);
    return r.code === 0 ? findBreach(JSON.parse(r.stdout)) : null;
  } catch {
    return null;
  }
}

/**
 * A message only if an item has `hardCap != null && used >= hardCap` (hard caps are explicit, off by default);
 * null on any failure (fail open). Cached 2 s per runner so a burst of tool calls spawns one process.
 */
export function capBreach(run: Run, now: () => number = Date.now): Promise<string | null> {
  return cached(run, 'cap', CAP_TTL_MS, now(), () => capOnce(run));
}
