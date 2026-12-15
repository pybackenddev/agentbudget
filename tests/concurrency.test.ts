import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { openLedger } from '../src/core/ledger.js';
import { runCli, tmpDb } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

describe('concurrency', () => {
  it('8 processes x 25 snapshot calls against one fresh db path all exit 0 and leave exactly 200 rows', async () => {
    const d = tmpDb();
    cleanups.push(d.cleanup);
    const worker = async (w: number): Promise<number[]> => {
      const codes: number[] = [];
      for (let i = 0; i < 25; i++) {
        const r = await runCli(['snapshot', '--agent', 'claude-code', '--session', `w${w}-${i}`, '--cost', '1'],
          { env: { AGENT_BUDGET_DB: d.path } });
        codes.push(r.code);
      }
      return codes;
    };
    const all = (await Promise.all(Array.from({ length: 8 }, (_, w) => worker(w)))).flat();
    expect(all).toHaveLength(200);
    expect(all.every((c) => c === 0)).toBe(true);
    const l = openLedger(d.path);
    expect(l.recent({}).length).toBe(200);
    l.close();
  }, 120_000);

  it('6 processes opening a fresh db simultaneously all succeed and user_version is 2', async () => {
    const d = tmpDb();
    cleanups.push(d.cleanup);
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) =>
      runCli(['snapshot', '--agent', 'opencode', '--session', `p${i}`, '--cost', '1'], { env: { AGENT_BUDGET_DB: d.path } })));
    expect(rs.map((r) => r.code)).toEqual([0, 0, 0, 0, 0, 0]);
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const raw = new DatabaseSync(d.path);
    expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
    raw.close();
  });

  it('10 rounds x 8 processes each opening a brand-new db at once: every process exits 0 and logs no error', async () => {
    for (let round = 0; round < 10; round++) {
      const d = tmpDb();
      cleanups.push(d.cleanup);
      const rs = await Promise.all(Array.from({ length: 8 }, (_, i) =>
        runCli(['snapshot', '--agent', 'opencode', '--session', `r${round}p${i}`, '--cost', '1'], { env: { AGENT_BUDGET_DB: d.path } })));
      expect(rs.map((r) => r.code)).toEqual(Array(8).fill(0));
      expect(existsSync(join(dirname(d.path), 'errors.log'))).toBe(false);
      const l = openLedger(d.path);
      expect(l.recent({}).length).toBe(8);
      l.close();
    }
  }, 120_000);
});
