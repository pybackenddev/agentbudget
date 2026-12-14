import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fakeIo } from './helpers.js';

vi.mock('../src/commands/init.js', () => ({
  default: async () => { throw new Error('boom-init'); },
  runInit: async () => { throw new Error('boom-init'); },
  runUninstall: async () => { throw new Error('boom-uninstall'); },
}));
vi.mock('../src/commands/uninstall.js', () => ({ default: async () => { throw new Error('boom-uninstall'); } }));
vi.mock('../src/commands/hook.js', () => ({ default: async () => { throw new Error('boom-hook'); } }));

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
function env(): { env: NodeJS.ProcessEnv; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'agent-budget-cli-'));
  dirs.push(dir);
  return { env: { AGENT_BUDGET_DB: join(dir, 'ledger.db') }, log: join(dir, 'errors.log') };
}

describe('main() failure policy', () => {
  it.each(['init', 'uninstall'])('%s: a rejection becomes stderr text, exit 1 and a log entry', async (name) => {
    const { main } = await import('../src/cli.js');
    const e = env();
    const io = fakeIo('', e.env);
    expect(await main([name], io)).toBe(1);
    expect(io.err).toContain(`agent-budget ${name}`);
    expect(io.err).toContain(`boom-${name}`);
    expect(readFileSync(e.log, 'utf8')).toContain(`[${name}]`);
  });

  it('hot-path commands keep propagating (the entry point maps that to a silent exit 0)', async () => {
    const { main } = await import('../src/cli.js');
    await expect(main(['hook'], fakeIo('', env().env))).rejects.toThrow('boom-hook');
  });
});
