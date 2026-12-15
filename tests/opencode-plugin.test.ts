import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Run } from '../src/opencode/bridge.js';
import { setupBudget } from '../src/opencode/plugin.js';
import { BIN_NAME, PKG_NAME } from '../src/meta.js';
import { loadFixture, runCli, tmpDb } from './helpers.js';

const fx = JSON.parse(loadFixture('opencode-events.json')) as Record<string, any>;
const ROOT = resolve(import.meta.dirname, '..');

/** A fake plugin Context: captures hooks and replays pushed events through `event.subscribe()`. */
function fakeCtx() {
  const hooks: Record<string, (input: any) => unknown> = {};
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  let closed = false;
  let subscribeOpts: any;
  const ctx = {
    session: { hook: async (name: string, cb: (i: any) => unknown) => { hooks[`session.${name}`] = cb; return { dispose: async () => {} }; } },
    tool: { hook: async (name: string, cb: (i: any) => unknown) => { hooks[`tool.${name}`] = cb; return { dispose: async () => {} }; } },
    event: {
      subscribe: (o?: any) => {
        subscribeOpts = o;
        return (async function* () {
          while (!closed) {
            if (queue.length) yield queue.shift();
            else await new Promise<void>((r) => { wake = r; });
          }
        })();
      },
    },
  };
  return {
    ctx: ctx as any,
    hooks,
    emit(ev: unknown) { queue.push(ev); wake?.(); },
    close() { closed = true; wake?.(); },
    opts: () => subscribeOpts,
  };
}

function recorder(stdout = ''): { run: Run; calls: string[][] } {
  const calls: string[][] = [];
  return { calls, run: async (args) => { calls.push(args); return { code: 0, stdout }; } };
}

describe('plugin module', () => {
  it('loads (import succeeds) and default-exports a plugin definition for the pinned API', async () => {
    const mod = await import('../src/opencode/plugin.js');
    expect(mod.default.id).toBe(BIN_NAME);
    expect(typeof mod.default.setup).toBe('function');
  });
});

describe('cost events', () => {
  it('a cost-bearing event produces exactly one snapshot call with the cost from data.cost', async () => {
    const { run, calls } = recorder();
    const f = fakeCtx();
    const h = await setupBudget(f.ctx, run);
    f.emit(fx.costBearingEvent);
    await vi.waitFor(() => expect(calls.length).toBe(1));
    await h.idle();
    expect(calls).toEqual([['snapshot', '--agent', 'opencode', '--session', fx.costBearingEvent.data.sessionID,
      '--cost', '0.0123', '--input-tokens', '2150', '--output-tokens', '340']]);
    h.stop(); f.close();
  });

  it('sends the CUMULATIVE per-session total (step.ended + usage.recorded), never a delta, and ignores usage.updated', async () => {
    const { run, calls } = recorder();
    const f = fakeCtx();
    const h = await setupBudget(f.ctx, run);
    f.emit(fx.costBearingEvent);
    await vi.waitFor(() => expect(calls.length).toBe(1));
    f.emit(fx.usageUpdatedEvent);
    f.emit(fx.usageRecordedEvent);
    f.emit(fx.usageRecordedEvent); // redelivered, same id
    await vi.waitFor(() => expect(calls.length).toBe(2));
    await h.idle();
    expect(calls.length).toBe(2);
    expect(calls[1]![calls[1]!.indexOf('--cost') + 1]).toBe('0.013');
    h.stop(); f.close();
  });

  it('does not spawn for streaming or other events', async () => {
    const { run, calls } = recorder();
    const f = fakeCtx();
    const h = await setupBudget(f.ctx, run);
    for (let i = 0; i < 20; i++) f.emit({ id: `d${i}`, type: 'session.text.delta', data: { sessionID: 's', delta: 'x' } });
    f.emit(fx.usageUpdatedEvent);
    f.emit(fx.costBearingEvent);
    await vi.waitFor(() => expect(calls.length).toBe(1));
    await h.idle();
    expect(calls.length).toBe(1);
    h.stop(); f.close();
  });

  it('subscribes WITHOUT a types filter (usage.recorded is not in the 2.5.1 subscribe enum) and attaches the model seen by the context hook', async () => {
    const { run, calls } = recorder();
    const f = fakeCtx();
    const h = await setupBudget(f.ctx, run);
    expect(f.opts().types).toBeUndefined();
    await f.hooks['session.context']!({ sessionID: fx.costBearingEvent.data.sessionID, model: { id: 'fake-model', providerID: 'p' }, system: [] });
    f.emit(fx.costBearingEvent);
    await vi.waitFor(() => expect(calls.some((c) => c[0] === 'snapshot')).toBe(true));
    await h.idle();
    const snap = calls.find((c) => c[0] === 'snapshot')!;
    expect(snap.slice(-2)).toEqual(['--model', 'fake-model']);
    h.stop(); f.close();
  });

  it('a throwing event stream or runner never escapes', async () => {
    const f = fakeCtx();
    f.ctx.event.subscribe = () => { throw new Error('no stream'); };
    await expect(setupBudget(f.ctx, async () => { throw new Error('x'); })).resolves.toBeDefined();
  });
});

describe('system context hook', () => {
  it('appends the budget line to the system array as a text part', async () => {
    const { run, calls } = recorder('[agentbudget] session: $1.00\n');
    const f = fakeCtx();
    await setupBudget(f.ctx, run);
    const input = structuredClone(fx.systemContextHookInput);
    await f.hooks['session.context']!(input);
    expect(input.system).toEqual([
      { type: 'text', text: 'You are a coding agent.' },
      { type: 'text', text: '[agentbudget] session: $1.00' },
    ]);
    expect(calls[0]).toEqual(['forecast', '--agent', 'opencode', '--line']);
  });

  it('leaves system untouched when there is no line or the runner fails', async () => {
    for (const run of [recorder('').run, (async () => { throw new Error('x'); }) as Run]) {
      const f = fakeCtx();
      await setupBudget(f.ctx, run);
      const input = structuredClone(fx.systemContextHookInput);
      await expect(f.hooks['session.context']!(input)).resolves.toBeUndefined();
      expect(input.system).toHaveLength(1);
    }
  });
});

describe('tool.execute.before hook', () => {
  const capView = (used: number, hardCap: number | null): string => JSON.stringify({
    generatedAt: 1,
    agents: [{ agent: 'opencode', asOf: 1, forecasts: [{ scope: 'session', unit: 'usd', status: 'insufficient-data', used, hardCap }] }],
  });

  it('does not throw without a cap (or on failure)', async () => {
    for (const run of [recorder(capView(99, null)).run, recorder('{"agents":[]}').run, (async () => { throw new Error('x'); }) as Run]) {
      const f = fakeCtx();
      await setupBudget(f.ctx, run);
      await expect(f.hooks['tool.execute.before']!(structuredClone(fx.toolExecuteBeforeInput))).resolves.toBeUndefined();
    }
  });

  it('throws once per call with the cap message when capBreach is non-null', async () => {
    const { run, calls } = recorder(capView(5, 5));
    const f = fakeCtx();
    await setupBudget(f.ctx, run);
    await expect(f.hooks['tool.execute.before']!(structuredClone(fx.toolExecuteBeforeInput))).rejects.toThrow(/hard cap reached \(\$5\.00 used, cap \$5\.00\)/);
    expect(calls[0]).toEqual(['forecast', '--agent', 'opencode', '--json']);
  });
});

describe('import boundary', () => {
  it('the hand-written name literals in src/opencode are pinned to src/meta.ts (BIN_NAME: command, plugin id, message prefix; never the scoped PKG_NAME)', () => {
    const dir = join(ROOT, 'src', 'opencode');
    const text = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n');
    expect(text).toContain(`id: '${BIN_NAME}'`);
    expect(text).toContain(`\`${BIN_NAME}: \${agent}`);
    expect(text).toContain(`Runs \`${BIN_NAME} <args>\``);
    expect(text).not.toContain(PKG_NAME); // the package spec is not used by the plugin; it spawns the sibling dist/cli.js
    expect(text).not.toMatch(/agent-budget/); // the legacy working title
  });

  it('src/opencode never imports from src/core (CLI contract only) or the commands', () => {
    const dir = join(ROOT, 'src', 'opencode');
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files).toEqual(expect.arrayContaining(['bridge.ts', 'plugin.ts', 'usage.ts']));
    for (const f of files) {
      const specs = [...readFileSync(join(dir, f), 'utf8').matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const s of specs) expect(s, `${f} imports ${s}`).not.toMatch(/core|commands|\.\.\/(cli|io|meta)/);
    }
  });

  it('bridge.ts and usage.ts import no OpenCode package; only plugin.ts does', () => {
    for (const f of ['bridge.ts', 'usage.ts']) expect(readFileSync(join(ROOT, 'src', 'opencode', f), 'utf8')).not.toMatch(/@opencode/);
  });

  it('the hot-path bundle (dist/cli.js and its chunks) does not reference the OpenCode plugin package', () => {
    const dist = join(ROOT, 'dist');
    for (const f of readdirSync(dist).filter((n) => n.endsWith('.js') && n !== 'plugin.js')) {
      expect(readFileSync(join(dist, f), 'utf8'), f).not.toMatch(/@opencode\//);
    }
  });
});

/** The session item's `used` from the built CLI, or NaN while nothing is recorded yet. */
async function sessionUsed(env: NodeJS.ProcessEnv): Promise<number> {
  const out = (await runCli(['forecast', '--agent', 'opencode', '--json'], { env })).stdout;
  const items = (JSON.parse(out).agents[0]?.forecasts ?? []) as Array<{ scope: string; used: number }>;
  return items.find((i) => i.scope === 'session')?.used ?? Number.NaN;
}

describe('e2e through the built CLI (temp db only)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it('snapshot receives the cumulative total: the ledger shows the SUM, not the last delta, and a hard cap trips', async () => {
    const d = tmpDb();
    cleanups.push(d.cleanup);
    const cfg = mkdtempSync(join(tmpdir(), 'agentbudget-oc-cfg-'));
    cleanups.push(() => rmSync(cfg, { recursive: true, force: true }));
    writeFileSync(join(cfg, 'config.json'), JSON.stringify({ hardCaps: { sessionUsd: 0.5 } }));
    const env = { PATH: process.env.PATH, HOME: cfg, AGENT_BUDGET_DB: d.path, AGENT_BUDGET_CONFIG: join(cfg, 'config.json') };
    const { spawnRunner } = await import('../src/opencode/bridge.js');
    const run = spawnRunner(join(ROOT, 'dist', 'cli.js'), env, 10_000);
    const f = fakeCtx();
    const h = await setupBudget(f.ctx, run);
    f.emit({ ...fx.costBearingEvent, id: 'e1', data: { ...fx.costBearingEvent.data, cost: 0.3 } });
    await vi.waitFor(async () => expect(await sessionUsed(env)).toBeCloseTo(0.3, 6), { timeout: 20_000 });
    f.emit({ ...fx.costBearingEvent, id: 'e2', data: { ...fx.costBearingEvent.data, cost: 0.3 } });
    await vi.waitFor(async () => expect(await sessionUsed(env)).toBeCloseTo(0.6, 6), { timeout: 20_000 });
    await h.idle();
    const msg = await Promise.resolve(f.hooks['tool.execute.before']!(structuredClone(fx.toolExecuteBeforeInput))).then(() => '', (e: Error) => e.message);
    expect(msg).toContain('hard cap reached');
    h.stop(); f.close();
  }, 60_000);
});
