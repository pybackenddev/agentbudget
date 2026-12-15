import { describe, expect, it } from 'vitest';
import { CHAIN_MAX_OUTPUT, CHAIN_TIMEOUT_MS, runChained } from '../src/core/chain.js';

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

describe('runChained', () => {
  it('has the documented bounds', () => {
    expect(CHAIN_TIMEOUT_MS).toBe(2000);
    expect(CHAIN_MAX_OUTPUT).toBe(65536);
  });

  it('echo hi | cat passthrough: stdin is delivered to the command, output "hi\\n", ok true', async () => {
    expect(await runChained('cat', 'hi\n')).toEqual({ output: 'hi\n', ok: true });
  });

  it('non-zero exit: ok false, output is whatever it printed', async () => {
    expect(await runChained('printf partial; exit 3', '')).toEqual({ output: 'partial', ok: false });
  });

  it('hanging command (sleep 30) returns within timeoutMs 300 (well under the 30 s sleep) with ok false, and the child is gone afterwards', async () => {
    const t0 = Date.now();
    const r = await runChained('echo $$; exec sleep 30', '', { timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(2500);
    expect(r.ok).toBe(false);
    const pid = Number(r.output.trim());
    expect(Number.isInteger(pid) && pid > 1).toBe(true);
    await new Promise((res) => setTimeout(res, 100));
    expect(alive(pid)).toBe(false);
  });

  it('kills grandchildren too (process group), and does not wait for a backgrounded holder of stdout', async () => {
    const t0 = Date.now();
    const r = await runChained('sleep 30 & echo $!; wait', '', { timeoutMs: 300 });
    expect(Date.now() - t0).toBeLessThan(2500);
    const pid = Number(r.output.trim());
    await new Promise((res) => setTimeout(res, 100));
    expect(alive(pid)).toBe(false);
  });

  it('a command that ignores stdin (and closes early) does not cause a rejection', async () => {
    const r = await runChained('true', 'x'.repeat(1_000_000));
    expect(r.ok).toBe(true);
  });

  it('command not found → ok false, no rejection', async () => {
    const r = await runChained('definitely-not-a-real-command-xyz', '');
    expect(r.ok).toBe(false);
  });

  it('an unusable cwd → ok false, no rejection', async () => {
    const r = await runChained('echo hi', '', { cwd: '/nonexistent/dir/for/test' });
    expect(r.ok).toBe(false);
  });

  it('output over 64 KiB is truncated to CHAIN_MAX_OUTPUT', async () => {
    const r = await runChained('head -c 200000 /dev/zero | tr "\\0" a', '');
    expect(r.ok).toBe(true);
    expect(r.output.length).toBe(CHAIN_MAX_OUTPUT);
  });
});
