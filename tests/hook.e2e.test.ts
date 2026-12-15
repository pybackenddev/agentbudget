import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { openLedger } from '../src/core/ledger.js';
import { loadFixture, runCli, seedCost, seedPlan, tmpDb } from './helpers.js';

const NOW = 1_700_006_400 + 43_200;
const RESET = NOW + 7200;
const STDIN = loadFixture('hook-userpromptsubmit.json');
const OVERHEAD_MS = 150; // idle ~60 ms, 2-core contention ~90 ms

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function setup(config?: unknown | string): { db: string; cfg: string; env: NodeJS.ProcessEnv } {
  const d = tmpDb();
  cleanups.push(d.cleanup);
  const cfg = join(dirname(d.path), 'config.json');
  if (config !== undefined) writeFileSync(cfg, typeof config === 'string' ? config : JSON.stringify(config));
  return { db: d.path, cfg, env: { AGENT_BUDGET_DB: d.path, AGENT_BUDGET_CONFIG: cfg, AGENT_BUDGET_NOW: String(NOW) } };
}
function seed(db: string, five: number): void {
  const l = openLedger(db);
  seedPlan(l, NOW - 60, { five: [five, RESET] });
  l.close();
}
function corrupt(db: string): void { writeFileSync(db, randomBytes(4096)); }
function validOrEmpty(stdout: string): void {
  if (stdout === '') return;
  expect(JSON.parse(stdout).hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
}

describe('hook e2e', () => {
  it('injects JSON context and exits 0 against a seeded db, with clean stderr', async () => {
    const s = setup();
    seed(s.db, 42);
    const r = await runCli(['hook'], { stdin: STDIN, env: s.env });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('5h: 42% used');
  });

  it('an explicit hard cap blocks with exit 2, empty stdout and the stderr message', async () => {
    const s = setup({ hardCaps: { fiveHourPercent: 90 } });
    seed(s.db, 92);
    const r = await runCli(['hook'], { stdin: STDIN, env: s.env });
    expect(r.code).toBe(2);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain('hard cap reached');
    expect(r.stderr).toContain(s.cfg);
  });

  it('fail-open: a db path that is a corrupt file -> exit 0, empty stdout/stderr, errors.log written', async () => {
    const s = setup();
    corrupt(s.db);
    const r = await runCli(['hook'], { stdin: STDIN, env: s.env });
    expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
    const log = join(dirname(s.db), 'errors.log');
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf8')).toContain('[hook]');
  });

  it('fail-open: invalid config file -> exit 0 and NO block even when the db holds 99%', async () => {
    const s = setup('{ "hardCaps": { "fiveHourPercent": 90 ');
    seed(s.db, 99);
    const r = await runCli(['hook'], { stdin: STDIN, env: s.env });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    validOrEmpty(r.stdout);
  });

  it('fail-open: a typo\'d config key is not a block either (hardcaps)', async () => {
    const s = setup({ hardcaps: { fiveHourPercent: 90 } });
    seed(s.db, 99);
    const r = await runCli(['hook'], { stdin: STDIN, env: s.env });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
  });

  it('onFailure "block" set explicitly + corrupt db -> exit 2; default config + corrupt db -> exit 0', async () => {
    const blocking = setup({ onFailure: 'block' });
    corrupt(blocking.db);
    const b = await runCli(['hook'], { stdin: STDIN, env: blocking.env });
    expect(b.code).toBe(2);
    expect(b.stdout).toBe('');
    // the one fail-closed path must say why: ONE short line pointing at errors.log
    const log = join(dirname(blocking.db), 'errors.log');
    expect(b.stderr.trimEnd().split('\n')).toHaveLength(1);
    expect(b.stderr).toContain(log);
    expect(b.stderr.length).toBeLessThan(300);
    expect(existsSync(log)).toBe(true);
    const dflt = setup();
    corrupt(dflt.db);
    expect(await runCli(['hook'], { stdin: STDIN, env: dflt.env })).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('onFailure "block" + a healthy hook run stays silent on stderr (the line is for internal errors only)', async () => {
    const s = setup({ onFailure: 'block' });
    seed(s.db, 42);
    const r = await runCli(['hook'], { stdin: STDIN, env: s.env });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(await runCli(['hook'], { stdin: '{', env: s.env })).toMatchObject({ code: 0, stdout: '', stderr: '' });
  });

  it('malformed stdin -> exit 0, empty output', async () => {
    const s = setup();
    seed(s.db, 99);
    for (const stdin of ['', '{', 'not json']) {
      expect(await runCli(['hook'], { stdin, env: s.env })).toMatchObject({ code: 0, stdout: '', stderr: '' });
    }
  });

  it('a locked ledger (external exclusive lock) -> exit 0, empty stdout, within the hook deadline', async () => {
    const s = setup();
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(s.db); // rollback-journal mode: EXCLUSIVE blocks readers
    raw.exec('CREATE TABLE t(x)');
    raw.exec('BEGIN EXCLUSIVE');
    try {
      const r = await runCli(['hook'], { stdin: STDIN, env: s.env });
      expect(r).toMatchObject({ code: 0, stdout: '', stderr: '' });
      expect(r.ms).toBeLessThan(3500);
      // non-vacuous: empty stdout alone would also be an empty ledger; the lock must be what stopped it
      expect(readFileSync(join(dirname(s.db), 'errors.log'), 'utf8')).toMatch(/\[hook\].*(locked|busy)/is);
    } finally {
      raw.exec('ROLLBACK');
      raw.close();
    }
  });

  it('stdin that never closes -> exit 0, empty stdout, no hang', async () => {
    const s = setup();
    seed(s.db, 99);
    const t0 = Date.now();
    const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'dist', 'cli.js'), 'hook'], {
      env: { PATH: process.env.PATH, HOME: dirname(s.db), ...s.env },
    });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stdin.write('{"hook_event_name":'); // partial, never ended
    const code = await new Promise<number>((res) => child.on('close', (c) => res(c ?? -1)));
    expect(code).toBe(0);
    expect(out).toBe('');
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(readFileSync(join(dirname(s.db), 'errors.log'), 'utf8')).toContain('timed out');
  });

  it('hook while 4 concurrent statusline/snapshot writers run -> every invocation exits 0 with valid JSON or empty stdout', async () => {
    const s = setup();
    seed(s.db, 50);
    let stop = false;
    const sl = loadFixture('statusline-full.json');
    const writer = async (w: number): Promise<void> => {
      for (let i = 0; !stop; i++) {
        const env = { ...s.env, AGENT_BUDGET_NOW: String(NOW + w * 1000 + i * 40) };
        if (w % 2) await runCli(['statusline', '--silent'], { stdin: sl.replace('0.01234', String(0.01 + i)), env });
        else await runCli(['snapshot', '--agent', 'opencode', '--session', `w${w}`, '--cost', String(i)], { env });
      }
    };
    const writers = Array.from({ length: 4 }, (_, w) => writer(w));
    const results = [];
    for (let i = 0; i < 12; i++) results.push(await runCli(['hook'], { stdin: STDIN, env: s.env }));
    stop = true;
    await Promise.all(writers);
    for (const r of results) {
      expect(r.code).toBe(0);
      expect(r.stderr).toBe('');
      validOrEmpty(r.stdout);
    }
  });

  it('latency: hook overhead above bare node startup is small (median of 15 interleaved runs)', async () => {
    // Absolute wall-clock bounds flake on loaded shared CI runners (a 2-core runner running other test files in
    // parallel measured 294 ms against a 250 ms bound; the hook takes ~64 ms locally). So each hook run is paired
    // with a bare `node -e ""` run taken under the same conditions, and the assertion is on the difference. The
    // structural guard against latency growing with ledger size is the EXPLAIN QUERY PLAN test in ledger-daily.test.ts.
    const s = setup({ budgets: { sessionUsd: 5 } });
    seed(s.db, 42);
    const l = openLedger(s.db);
    seedCost(l, NOW - 30, '00000000-0000-4000-8000-000000000001', 1);
    l.close();
    const bare = async (): Promise<number> => {
      const t0 = performance.now();
      await new Promise<void>((res, rej) => {
        const c = spawn(process.execPath, ['-e', ''], { env: { PATH: process.env.PATH }, stdio: 'ignore' });
        c.on('error', rej);
        c.on('close', () => res());
      });
      return performance.now() - t0;
    };
    const median = (xs: number[]): number => {
      const v = [...xs].sort((x, y) => x - y);
      return v.length % 2 ? v[(v.length - 1) / 2]! : (v[v.length / 2 - 1]! + v[v.length / 2]!) / 2;
    };
    await runCli(['hook'], { stdin: STDIN, env: s.env }); // warm the fs cache
    await bare();
    const hook: number[] = [];
    const base: number[] = [];
    for (let i = 0; i < 15; i++) {
      base.push(await bare());
      hook.push((await runCli(['hook'], { stdin: STDIN, env: s.env })).ms);
    }
    const h = median(hook);
    const b = median(base);
    console.log(`hook median ${h.toFixed(0)} ms, bare node median ${b.toFixed(0)} ms, overhead ${(h - b).toFixed(0)} ms`);
    expect(h - b).toBeLessThan(OVERHEAD_MS);
    expect(h).toBeLessThan(1500); // hard ceiling: only a real hang/regression gets here, even on a loaded runner
  });
});
