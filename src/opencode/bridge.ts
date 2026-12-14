import { spawn } from 'node:child_process';
import { BIN_NAME } from '../meta.js';

/** Runs `agent-budget <args>`; the plugin talks to the package ONLY through this CLI contract. */
export type Run = (args: string[]) => Promise<{ code: number; stdout: string }>;
export interface OcUsage { sessionId: string; model: string | null; costUsd: number; inputTokens: number | null; outputTokens: number | null }

export const RUN_TIMEOUT_MS = 2000;
export const LINE_TTL_MS = 5000;
export const CAP_TTL_MS = 2000;
export const CAP_NULL_TTL_MS = 15_000;

/**
 * The executable that runs the CLI. OpenCode is a Bun-compiled single executable, so inside it `process.execPath`
 * is the OpenCode binary (which would ignore the script path and start another OpenCode). Order:
 * `AGENT_BUDGET_NODE` if set (non-empty), else `execPath` only when its basename is `node`/`node.exe`, else the
 * literal `node` resolved via PATH. Pure, for tests.
 */
export function resolveNode(env: NodeJS.ProcessEnv, execPath: string): string {
  if (env.AGENT_BUDGET_NODE) return env.AGENT_BUDGET_NODE;
  const base = execPath.split(/[\\/]/).pop() ?? '';
  return /^node(\.exe)?$/i.test(base) ? execPath : 'node';
}

export const ENOENT_BACKOFF_MS = 60_000;

export interface RunnerDeps { spawn?: typeof spawn; execPath?: string; now?: () => number }

/**
 * Default runner: `<node> <cli> <args>` (see resolveNode) with a 2 s timeout. stdio is piped (never inherited,
 * so nothing reaches OpenCode's TUI), the env passes through (AGENT_BUDGET_* overrides work), and a timed-out child
 * is killed. Resolves (never rejects) with code -1 on spawn error or timeout. After ENOENT (no `node` on PATH) it
 * stops spawning for 60 s (no spawn storm). No error log: logging lives in src/core, which this module must not
 * import, so the failure is silent (README: needs node >= 22.13 on PATH, or AGENT_BUDGET_NODE).
 */
export function spawnRunner(cliPath: string, env: NodeJS.ProcessEnv = process.env, timeoutMs = RUN_TIMEOUT_MS, deps: RunnerDeps = {}): Run {
  const doSpawn = deps.spawn ?? spawn;
  const now = deps.now ?? Date.now;
  const node = resolveNode(env, deps.execPath ?? process.execPath);
  let blockedUntil = 0;
  return (args) => new Promise((resolve) => {
    if (now() < blockedUntil) return resolve({ code: -1, stdout: '' });
    let stdout = '';
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout });
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = doSpawn(node, [cliPath, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      return finish(-1);
    }
    timer = setTimeout(() => { child.kill('SIGKILL'); finish(-1); }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
    child.stderr?.on('data', () => { /* drained and discarded */ });
    child.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') blockedUntil = now() + ENOENT_BACKOFF_MS;
      finish(-1);
    });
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

interface Cached { at: number; value: Promise<unknown>; ttl?: number }
const caches = new WeakMap<Run, Map<string, Cached>>();

/**
 * Per-runner TTL cache that also shares one in-flight call between concurrent callers. `ttlFor` picks the TTL from
 * the resolved value (so an empty/null result can be cached longer than a useful one).
 */
function cached<T>(run: Run, key: string, now: number, ttlFor: (v: T) => number, make: () => Promise<T>): Promise<T> {
  const m = caches.get(run) ?? new Map<string, Cached>();
  caches.set(run, m);
  const hit = m.get(key);
  if (hit && (hit.ttl === undefined || now - hit.at < hit.ttl)) return hit.value as Promise<T>;
  const entry: Cached = { at: now, value: make().then((v) => { entry.ttl = ttlFor(v); return v; }) };
  m.set(key, entry);
  return entry.value as Promise<T>;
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
  return cached(run, 'line', now(), () => LINE_TTL_MS, () => lineOnce(run));
}

const SCOPE: Record<string, string> = { five_hour: '5h', seven_day: '7d', session: 'session', daily: 'daily' };
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function breachMessage(agent: string, scope: string, unit: unknown, used: number, cap: number): string {
  const f = (n: number): string => (unit === 'usd' ? `$${n.toFixed(2)}` : `${Math.round(n)}%`);
  return `${BIN_NAME}: ${agent} ${SCOPE[scope] ?? scope} hard cap reached (${f(used)} used, cap ${f(cap)})`;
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
 * null on any failure (fail open). A breach is cached 2 s; a NULL result (no caps set, or a failure) is cached 15 s
 * so users without caps do not pay a node spawn per tool call. Consequence: a cap newly set or newly reached is
 * detected up to ~15 s late.
 */
export function capBreach(run: Run, now: () => number = Date.now): Promise<string | null> {
  return cached(run, 'cap', now(), (v: string | null) => (v === null ? CAP_NULL_TTL_MS : CAP_TTL_MS), () => capOnce(run));
}
