import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, type Config } from '../src/core/config.js';
import { runHook } from '../src/core/hook.js';
import { openLedger, type Ledger } from '../src/core/ledger.js';
import { loadFixture, seedCost, seedPlan, tmpDb } from './helpers.js';

beforeAll(() => { process.env.TZ = 'UTC'; });

const NOW = 1_700_006_400 + 43_200;
const RESET = NOW + 7200;
const FIXTURE = JSON.parse(loadFixture('hook-userpromptsubmit.json')) as Record<string, unknown>;
const STDIN = JSON.stringify({ ...FIXTURE, session_id: 'sess-1' });

const open: Array<{ l: Ledger; cleanup(): void }> = [];
afterEach(() => { while (open.length) { const o = open.pop()!; o.l.close(); o.cleanup(); } });
function ledger(): Ledger {
  const d = tmpDb();
  const l = openLedger(d.path);
  open.push({ l, cleanup: d.cleanup });
  return l;
}
function cfg(over: Partial<Config> = {}): Config {
  return { ...structuredClone(DEFAULT_CONFIG), ...over };
}
function run(l: Ledger, c: Config = cfg(), stdin: string = STDIN) {
  return runHook(stdin, { ledger: l, config: c, nowSec: NOW, configPath: '/cfg/agent-budget.json' });
}
function context(stdout: string): string {
  const j = JSON.parse(stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(j.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
  return j.hookSpecificOutput.additionalContext;
}

describe('runHook', () => {
  it('injects the budget line via hookSpecificOutput.additionalContext', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [42, RESET] });
    const r = run(l);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe('');
    expect(Object.keys(JSON.parse(r.stdout))).toEqual(['hookSpecificOutput']);
    expect(context(r.stdout)).toMatch(/^\[agent-budget\] 5h: 42% used, resets in 2h0m/);
  });

  it('warns at warnAtPercent (default 80): five_hour 85% -> WARNING, 79% -> none', () => {
    const hi = ledger();
    seedPlan(hi, NOW - 60, { five: [85, RESET] });
    expect(context(run(hi).stdout)).toContain('WARNING');
    const lo = ledger();
    seedPlan(lo, NOW - 60, { five: [79, RESET] });
    expect(context(run(lo).stdout)).not.toContain('WARNING');
  });

  it('no hard cap set: blocking never happens even at 99%', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [99, RESET], seven: [99, NOW + 400_000] });
    seedCost(l, NOW - 60, 'sess-1', 500);
    const r = run(l);
    expect(r.exitCode).toBe(0);
    expect(r.stderr).toBe('');
    expect(context(r.stdout)).toContain('WARNING');
  });

  it('hard cap fiveHourPercent 90 and usage 92 -> exit 2, stdout "", stderr names the cap and the config path', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [92, RESET] });
    const r = run(l, cfg({ hardCaps: { fiveHourPercent: 90 } }));
    expect(r).toMatchObject({ exitCode: 2, stdout: '' });
    expect(r.stderr).toMatch(/^agent-budget: hard cap reached \(.*5h.*\)\. Raise or remove hardCaps in \/cfg\/agent-budget\.json to continue\./);
  });

  it('hard cap below usage on an expired window does not block', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [95, NOW - 5] });
    expect(run(l, cfg({ hardCaps: { fiveHourPercent: 90 } })).exitCode).toBe(0);
  });

  it('hard cap sessionUsd 2 and session cost 2.5 -> exit 2', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 'sess-1', 2.5);
    const r = run(l, cfg({ hardCaps: { sessionUsd: 2 } }));
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain('hard cap reached');
  });

  it("another session's cost does not trip this session's cap", () => {
    const l = ledger();
    seedCost(l, NOW - 60, 'other', 9);
    expect(run(l, cfg({ hardCaps: { sessionUsd: 2 } })).exitCode).toBe(0);
  });

  it('empty ledger -> exit 0, stdout ""', () => {
    expect(run(ledger())).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  it('API-key ledger without budgets -> exit 0, stdout ""; with budgets.sessionUsd=5 the context shows the budget', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 'sess-1', 1.5);
    expect(run(l)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
    expect(context(run(l, cfg({ budgets: { sessionUsd: 5 } })).stdout)).toContain('session: $1.50 of $5.00');
  });

  it('ignores opencode rows', () => {
    const l = ledger();
    seedCost(l, NOW - 60, 'sess-1', 50, 'opencode');
    expect(run(l, cfg({ budgets: { sessionUsd: 5 }, hardCaps: { sessionUsd: 5 } }))).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  it('non-UserPromptSubmit event name -> exit 0, stdout ""', () => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [99, RESET] });
    const stdin = JSON.stringify({ ...FIXTURE, hook_event_name: 'PreToolUse' });
    expect(run(l, cfg({ hardCaps: { fiveHourPercent: 90 } }), stdin)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  it.each(['', '{', '[]', 'null', '"x"', '{"hook_event_name":5}'])('malformed stdin %j -> exit 0, stdout ""', (stdin) => {
    const l = ledger();
    seedPlan(l, NOW - 60, { five: [99, RESET] });
    expect(run(l, cfg({ hardCaps: { fiveHourPercent: 90 } }), stdin)).toEqual({ exitCode: 0, stdout: '', stderr: '' });
  });

  it('a worst-case realistic line (all four scopes, ETAs, warning) stays far below the 10 000-char additionalContext cap', () => {
    const l = ledger();
    for (const [dt, a, b] of [[1800, 70, 40], [1200, 75, 41], [600, 80, 42], [0, 85, 43]] as const) {
      seedPlan(l, NOW - dt, { five: [a, RESET], seven: [b, NOW + 400_000] });
      seedCost(l, NOW - dt, 'sess-1', 1 + (1800 - dt) / 600);
    }
    const r = run(l, cfg({ budgets: { sessionUsd: 5, dailyUsd: 10 } }));
    const c = context(r.stdout);
    for (const seg of ['5h:', '7d:', 'session:', 'today:', 'WARNING', 'limit in ~']) expect(c).toContain(seg);
    expect(c.length).toBeLessThan(500);
  });
});
