import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openLedger } from '../../src/core/ledger.js';
import { loadFixture, runCli, seedCost, seedPlan, tmpDb } from '../helpers.js';

/**
 * Informational hook latency measurement. NOT part of `npm test`: run it with `npm run test:perf` (vitest.perf.config.ts,
 * files run one at a time, so nothing competes for the CPU).
 *
 * Wall-clock assertions are load-sensitive and cannot catch small regressions, so the bounds here are deliberately
 * generous: they only trip on a hang or a gross regression (seconds, not tens of ms). The regression that matters, hook
 * latency growing with ledger size, is guarded structurally by the EXPLAIN QUERY PLAN test in tests/ledger-daily.test.ts.
 */
const NOW = 1_700_006_400 + 43_200;
const RESET = NOW + 7200;
const RUNS = 15;
const HOOK_MEDIAN_MAX_MS = 1000;
const OVERHEAD_MAX_MS = 500;
const STDIN = loadFixture('hook-userpromptsubmit.json');

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

async function bareNode(): Promise<number> {
  const t0 = performance.now();
  await new Promise<void>((res, rej) => {
    const c = spawn(process.execPath, ['-e', ''], { env: { PATH: process.env.PATH }, stdio: 'ignore' });
    c.on('error', rej);
    c.on('close', () => res());
  });
  return performance.now() - t0;
}

function median(xs: number[]): number {
  const v = [...xs].sort((x, y) => x - y);
  return v.length % 2 ? v[(v.length - 1) / 2]! : (v[v.length / 2 - 1]! + v[v.length / 2]!) / 2;
}

describe('hook latency (perf run, informational)', () => {
  it(`median of ${RUNS} interleaved hook / bare node runs stays far below a hang (hook < ${HOOK_MEDIAN_MAX_MS} ms, overhead < ${OVERHEAD_MAX_MS} ms)`, async () => {
    const d = tmpDb();
    cleanups.push(d.cleanup);
    const cfg = join(dirname(d.path), 'config.json');
    writeFileSync(cfg, JSON.stringify({ budgets: { sessionUsd: 5 } }));
    const env = { AGENT_BUDGET_DB: d.path, AGENT_BUDGET_CONFIG: cfg, AGENT_BUDGET_NOW: String(NOW) };
    const l = openLedger(d.path);
    seedPlan(l, NOW - 60, { five: [42, RESET] });
    seedCost(l, NOW - 30, '00000000-0000-4000-8000-000000000001', 1);
    l.close();

    await runCli(['hook'], { stdin: STDIN, env }); // warm the fs cache
    await bareNode();
    const hook: number[] = [];
    const base: number[] = [];
    for (let i = 0; i < RUNS; i++) {
      base.push(await bareNode());
      hook.push((await runCli(['hook'], { stdin: STDIN, env })).ms);
    }
    const h = median(hook);
    const b = median(base);
    console.log(`hook median ${h.toFixed(0)} ms, bare node median ${b.toFixed(0)} ms, overhead ${(h - b).toFixed(0)} ms`);
    expect(h).toBeLessThan(HOOK_MEDIAN_MAX_MS);
    expect(h - b).toBeLessThan(OVERHEAD_MAX_MS);
  });
});
