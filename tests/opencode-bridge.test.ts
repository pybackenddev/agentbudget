import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  budgetLine, capBreach, createSnapshotWriter, resolveNode, spawnRunner, writeSnapshot, type OcUsage, type Run,
} from '../src/opencode/bridge.js';
import { UsageAccumulator } from '../src/opencode/usage.js';
import { loadFixture } from './helpers.js';

const U: OcUsage = { sessionId: 's1', model: 'm', costUsd: 0.42, inputTokens: 100, outputTokens: 50 };
const ok = (stdout = ''): Run => vi.fn(async () => ({ code: 0, stdout }));
const view = (forecasts: unknown[]): string => JSON.stringify({ generatedAt: 1, agents: [{ agent: 'opencode', asOf: 1, forecasts }] });
const item = (o: Record<string, unknown>): Record<string, unknown> => ({
  scope: 'session', unit: 'usd', status: 'ok', used: 1, current: 1, limit: null, hardCap: null,
  burnPerHour: null, secondsToLimit: null, hitsBeforeReset: null, ...o,
});

describe('writeSnapshot', () => {
  it('calls the snapshot CLI contract with exactly these args', async () => {
    const run = ok();
    await writeSnapshot(run, U);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(['snapshot', '--agent', 'opencode', '--session', 's1', '--cost', '0.42',
      '--input-tokens', '100', '--output-tokens', '50', '--model', 'm']);
  });

  it('omits null tokens and a null/empty model (never passes "")', async () => {
    const run = ok();
    await writeSnapshot(run, { sessionId: 's1', model: null, costUsd: 1, inputTokens: null, outputTokens: null });
    await writeSnapshot(run, { sessionId: 's1', model: '', costUsd: 1, inputTokens: null, outputTokens: 7 });
    const calls = (run as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0] as string[]);
    expect(calls[0]).toEqual(['snapshot', '--agent', 'opencode', '--session', 's1', '--cost', '1']);
    expect(calls[1]).toEqual(['snapshot', '--agent', 'opencode', '--session', 's1', '--cost', '1', '--output-tokens', '7']);
    expect(calls.flat()).not.toContain('');
  });

  it('swallows a rejecting runner and a non-zero exit (never throws)', async () => {
    await expect(writeSnapshot(async () => { throw new Error('boom'); }, U)).resolves.toBeUndefined();
    await expect(writeSnapshot(async () => ({ code: 2, stdout: '' }), U)).resolves.toBeUndefined();
  });
});

describe('createSnapshotWriter', () => {
  it('serialises writes and coalesces a burst to the newest total per session', async () => {
    const gates: Array<() => void> = [];
    let inflight = 0;
    let maxInflight = 0;
    const calls: string[][] = [];
    const run: Run = (args) => new Promise((res) => {
      calls.push(args);
      inflight++;
      maxInflight = Math.max(maxInflight, inflight);
      gates.push(() => { inflight--; res({ code: 0, stdout: '' }); });
    });
    const w = createSnapshotWriter(run);
    for (let i = 1; i <= 50; i++) w.push({ ...U, costUsd: i });
    await Promise.resolve();
    while (gates.length) { gates.shift()!(); await new Promise((r) => setImmediate(r)); }
    await w.idle();
    expect(maxInflight).toBe(1);
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(calls[calls.length - 1]).toContain('50');
  });

  it('never rejects when the runner rejects', async () => {
    const w = createSnapshotWriter(async () => { throw new Error('x'); });
    w.push(U);
    await expect(w.idle()).resolves.toBeUndefined();
  });
});

describe('budgetLine', () => {
  it('returns the trimmed stdout of `forecast --agent opencode --line`', async () => {
    const run = ok('[agent-budget] session: $1.00\n');
    expect(await budgetLine(run)).toBe('[agent-budget] session: $1.00');
    expect(run).toHaveBeenCalledWith(['forecast', '--agent', 'opencode', '--line']);
  });

  it('returns "" when run rejects, exits non-zero or prints nothing', async () => {
    expect(await budgetLine(async () => { throw new Error('x'); })).toBe('');
    expect(await budgetLine(async () => ({ code: 1, stdout: 'junk' }))).toBe('');
    expect(await budgetLine(ok(''))).toBe('');
  });

  it('a second call within 5 s does not call run again; after 5 s it does', async () => {
    const run = ok('L');
    let t = 1_000;
    const now = (): number => t;
    await budgetLine(run, now);
    t += 4_999;
    expect(await budgetLine(run, now)).toBe('L');
    expect(run).toHaveBeenCalledTimes(1);
    t += 2;
    await budgetLine(run, now);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('concurrent callers share one in-flight call', async () => {
    const run = ok('L');
    await Promise.all([budgetLine(run), budgetLine(run), budgetLine(run)]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('capBreach', () => {
  it('is null when hard caps are unset (items have hardCap null)', async () => {
    expect(await capBreach(ok(view([item({ used: 99999 })])))).toBeNull();
  });

  it('is null for an empty report and for unparsable or malformed output', async () => {
    expect(await capBreach(ok(JSON.stringify({ generatedAt: 1, agents: [] })))).toBeNull();
    expect(await capBreach(ok('not json'))).toBeNull();
    expect(await capBreach(ok('{"agents":[{"forecasts":[null,{"hardCap":"x","used":1}]}]}'))).toBeNull();
  });

  it('is a message when used >= hardCap, including a session item with insufficient-data and limit null', async () => {
    const run = ok(view([item({ status: 'insufficient-data', used: 5, limit: null, hardCap: 5 })]));
    const msg = await capBreach(run);
    expect(msg).toContain('session');
    expect(msg).toContain('$5.00');
    expect(run).toHaveBeenCalledWith(['forecast', '--agent', 'opencode', '--json']);
  });

  it('is null below the cap', async () => {
    expect(await capBreach(ok(view([item({ used: 4.99, hardCap: 5 })])))).toBeNull();
  });

  it('is null on a rejecting runner or non-zero exit (fail-open)', async () => {
    expect(await capBreach(async () => { throw new Error('x'); })).toBeNull();
    expect(await capBreach(async () => ({ code: 1, stdout: view([item({ used: 9, hardCap: 5 })]) }))).toBeNull();
  });

  it('caches a non-null result for 2 s so a burst of tool calls spawns one process', async () => {
    const run = ok(view([item({ used: 9, hardCap: 5 })]));
    const t = 0;
    await capBreach(run, () => t);
    await capBreach(run, () => t + 1_999);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await capBreach(run, () => t + 2_001)).not.toBeNull();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('caches a NULL result for 15 s (no caps configured: no node spawn per tool call)', async () => {
    const run = ok(view([item({ used: 1, hardCap: null })]));
    const t = 0;
    expect(await capBreach(run, () => t)).toBeNull();
    expect(await capBreach(run, () => t + 14_999)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
    await capBreach(run, () => t + 15_001);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('concurrent callers share the in-flight promise', async () => {
    const run = ok(view([]));
    await Promise.all([capBreach(run), capBreach(run), capBreach(run)]);
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('UsageAccumulator (cost contract)', () => {
  const fx = JSON.parse(loadFixture('opencode-events.json')) as Record<string, any>;
  const step = fx.costBearingEvent;
  const rec = fx.usageRecordedEvent;
  const upd = fx.usageUpdatedEvent;

  it('a step.ended event yields the verified cost and token fields', () => {
    const u = new UsageAccumulator().add(step, 'fake-model')!;
    expect(u).toEqual({ sessionId: step.data.sessionID, model: 'fake-model', costUsd: 0.0123, inputTokens: 1200 + 800 + 150, outputTokens: 340 });
  });

  it('sums step.ended AND usage.recorded into one cumulative per-session total', () => {
    const a = new UsageAccumulator();
    a.add(step);
    const u = a.add(rec)!;
    expect(u.costUsd).toBeCloseTo(0.0123 + 0.0007, 10);
    expect(u.inputTokens).toBe(1200 + 800 + 150 + 90);
    expect(u.outputTokens).toBe(340 + 12);
  });

  it('de-duplicates by event id (a re-delivered event is not added twice)', () => {
    const a = new UsageAccumulator();
    a.add(step);
    expect(a.add(step)).toBeNull();
    expect(a.add({ ...step, id: 'evt_other', data: { ...step.data, cost: 1 } })!.costUsd).toBeCloseTo(1.0123, 10);
  });

  it('NEVER adds session.usage.updated (or any other event type)', () => {
    const a = new UsageAccumulator();
    expect(a.add(upd)).toBeNull();
    a.add(step);
    expect(a.add(upd)).toBeNull();
    expect(a.add({ ...step, id: 'x2', type: 'session.text.delta' })).toBeNull();
    expect(a.add({ ...step, id: 'x3', type: 'session.step.started' })).toBeNull();
    expect(a.add({ ...rec, id: 'x4' })!.costUsd).toBeCloseTo(0.013, 10);
  });

  it('keeps totals per data.sessionID', () => {
    const a = new UsageAccumulator();
    a.add(step);
    const other = a.add({ ...step, id: 'e2', data: { ...step.data, sessionID: 'ses_B', cost: 5 } })!;
    expect(other).toMatchObject({ sessionId: 'ses_B', costUsd: 5 });
    expect(a.add({ ...step, id: 'e3' })!.costUsd).toBeCloseTo(0.0246, 10);
  });

  it('ignores malformed events (missing/negative/NaN cost, missing tokens or session id)', () => {
    const a = new UsageAccumulator();
    const bad = [
      { ...step, id: 'a', data: { ...step.data, cost: -1 } },
      { ...step, id: 'b', data: { ...step.data, cost: Number.NaN } },
      { ...step, id: 'c', data: { ...step.data, tokens: undefined } },
      { ...step, id: 'd', data: { ...step.data, sessionID: '' } },
      { ...step, id: undefined },
      null, 'x', 7,
    ];
    for (const e of bad) expect(a.add(e)).toBeNull();
  });
});

describe('spawnRunner (real child processes, temp dir only)', () => {
  function script(body: string): { cli: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), 'agent-budget-oc-'));
    const cli = join(dir, 'cli.mjs');
    writeFileSync(cli, body);
    return { cli, dir };
  }

  it('captures stdout, passes env through, and keeps stderr out of stdout', async () => {
    const { cli, dir } = script('console.error("noise"); console.log(process.env.AGENT_BUDGET_X + ":" + process.argv.slice(2).join(","));');
    try {
      const r = await spawnRunner(cli, { ...process.env, AGENT_BUDGET_X: 'v' })(['a', 'b']);
      expect(r).toEqual({ code: 0, stdout: 'v:a,b\n' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('kills a child that exceeds the timeout (no orphan) and resolves non-zero', async () => {
    const { cli, dir } = script('import {writeFileSync} from "node:fs"; writeFileSync(process.argv[2], String(process.pid)); setInterval(()=>{}, 1000);');
    const pidFile = join(dir, 'pid');
    try {
      const t0 = Date.now();
      const r = await spawnRunner(cli, process.env, 300)([pidFile]);
      expect(r.code).not.toBe(0);
      expect(Date.now() - t0).toBeLessThan(3000);
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
      const pid = Number(readFileSync(pidFile, 'utf8'));
      await vi.waitFor(() => {
        let alive = true;
        try { process.kill(pid, 0); } catch { alive = false; }
        expect(alive).toBe(false);
      });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a missing CLI resolves non-zero instead of rejecting', async () => {
    const r = await spawnRunner(join(tmpdir(), 'agent-budget-does-not-exist', 'cli.js'))(['x']);
    expect(r.code).not.toBe(0);
  });
});

describe('resolveNode (OpenCode is a Bun binary: process.execPath is not node)', () => {
  it('prefers AGENT_BUDGET_NODE', () => {
    expect(resolveNode({ AGENT_BUDGET_NODE: '/opt/node22/bin/node' }, '/usr/local/bin/opencode')).toBe('/opt/node22/bin/node');
  });
  it('uses execPath when its basename is node', () => {
    expect(resolveNode({}, '/usr/bin/node')).toBe('/usr/bin/node');
    expect(resolveNode({}, 'C:\\Program Files\\nodejs\\NODE.EXE')).toBe('C:\\Program Files\\nodejs\\NODE.EXE');
  });
  it("falls back to the literal 'node' (via PATH) for any other execPath", () => {
    expect(resolveNode({}, '/usr/local/bin/opencode')).toBe('node');
    expect(resolveNode({}, 'C:\\Users\\x\\opencode.exe')).toBe('node');
    expect(resolveNode({}, '/usr/bin/nodejs-wrapper')).toBe('node');
    expect(resolveNode({ AGENT_BUDGET_NODE: '' }, '/usr/local/bin/bun')).toBe('node');
  });
});

describe('spawnRunner executable choice and ENOENT backoff (injected spawn)', () => {
  type SpawnFn = NonNullable<NonNullable<Parameters<typeof spawnRunner>[3]>['spawn']>;
  function fakeSpawn(behave: (child: any) => void): { spawn: SpawnFn; calls: Array<{ cmd: string; args: string[] }> } {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const spawn = ((cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      const child: any = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => behave(child));
      return child;
    }) as unknown as SpawnFn;
    return { spawn, calls };
  }

  it('never spawns a non-node execPath; spawns resolved `node` with the CLI path first', async () => {
    const f = fakeSpawn((c) => { c.stdout.emit('data', Buffer.from('ok')); c.emit('close', 0); });
    const r = await spawnRunner('/pkg/dist/cli.js', {}, 2000, { spawn: f.spawn, execPath: '/usr/local/bin/opencode' })(['forecast']);
    expect(r).toEqual({ code: 0, stdout: 'ok' });
    expect(f.calls).toEqual([{ cmd: 'node', args: ['/pkg/dist/cli.js', 'forecast'] }]);
  });

  it('honours AGENT_BUDGET_NODE from the env passed to the runner', async () => {
    const f = fakeSpawn((c) => c.emit('close', 0));
    await spawnRunner('/c.js', { AGENT_BUDGET_NODE: '/n/node' }, 2000, { spawn: f.spawn, execPath: '/usr/local/bin/opencode' })([]);
    expect(f.calls[0]!.cmd).toBe('/n/node');
  });

  it('ENOENT is fail-open (-1) and no spawn is attempted again for 60 s', async () => {
    const f = fakeSpawn((c) => c.emit('error', Object.assign(new Error('spawn node ENOENT'), { code: 'ENOENT' })));
    let t = 1_000;
    const run = spawnRunner('/c.js', {}, 2000, { spawn: f.spawn, execPath: '/x/opencode', now: () => t });
    expect((await run(['a'])).code).toBe(-1);
    t += 59_000;
    expect((await run(['a'])).code).toBe(-1);
    expect((await run(['a'])).code).toBe(-1);
    expect(f.calls.length).toBe(1);
    t += 1_001;
    await run(['a']);
    expect(f.calls.length).toBe(2);
  });

  it('a non-ENOENT error does not start the 60 s backoff', async () => {
    const f = fakeSpawn((c) => c.emit('error', Object.assign(new Error('boom'), { code: 'EACCES' })));
    const run = spawnRunner('/c.js', {}, 2000, { spawn: f.spawn, execPath: '/x/opencode', now: () => 0 });
    await run([]); await run([]);
    expect(f.calls.length).toBe(2);
  });

  it('a synchronous spawn throw is fail-open', async () => {
    const spawn = (() => { throw new Error('sync'); }) as unknown as SpawnFn;
    expect((await spawnRunner('/c.js', {}, 2000, { spawn })([])).code).toBe(-1);
  });
});
