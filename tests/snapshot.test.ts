import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { openLedger } from '../src/core/ledger.js';
import { runCli, tmpDb } from './helpers.js';

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });
function db() { const d = tmpDb(); cleanups.push(d.cleanup); return d; }

describe('snapshot command', () => {
  it('writes one session-cost row for opencode', async () => {
    const d = db();
    const r = await runCli(['snapshot', '--agent', 'opencode', '--session', 's1', '--cost', '0.42', '--input-tokens', '100'],
      { env: { AGENT_BUDGET_DB: d.path } });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const l = openLedger(d.path);
    const rows = l.recent({});
    l.close();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'session-cost', agent: 'opencode', sessionId: 's1', costUsd: 0.42, inputTokens: 100 });
  });

  it('missing --cost exits 2 and writes nothing', async () => {
    const d = db();
    const r = await runCli(['snapshot', '--agent', 'opencode', '--session', 's1'], { env: { AGENT_BUDGET_DB: d.path } });
    expect(r.code).toBe(2);
    expect(existsSync(d.path) ? (() => { const l = openLedger(d.path); const n = l.recent({}).length; l.close(); return n; })() : 0).toBe(0);
  });

  it('--agent bogus exits 2', async () => {
    const d = db();
    const r = await runCli(['snapshot', '--agent', 'bogus', '--session', 's1', '--cost', '1'], { env: { AGENT_BUDGET_DB: d.path } });
    expect(r.code).toBe(2);
  });
});
