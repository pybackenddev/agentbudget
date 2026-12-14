import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Io } from '../src/io.js';

const ROOT = resolve(import.meta.dirname, '..');

export function tmpDb(): { path: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'agent-budget-test-'));
  return { path: join(dir, 'ledger.db'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function loadFixture(name: string): string {
  return readFileSync(join(ROOT, 'tests', 'fixtures', name), 'utf8');
}

export function fakeIo(stdin = '', env: NodeJS.ProcessEnv = {}): Io & { out: string; err: string } {
  const io = {
    out: '',
    err: '',
    env,
    stdin: async () => stdin,
    stdout(s: string) { io.out += s; },
    stderr(s: string) { io.err += s; },
  };
  return io;
}

/** Spawns `node dist/cli.js`. HOME is isolated so nothing touches the real home dir. */
export function runCli(
  args: string[],
  o: { stdin?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ stdout: string; stderr: string; code: number; ms: number }> {
  return new Promise((res, rej) => {
    const t0 = performance.now();
    const home = mkdtempSync(join(tmpdir(), 'agent-budget-home-'));
    const child = spawn(process.execPath, [join(ROOT, 'dist', 'cli.js'), ...args], {
      env: { PATH: process.env.PATH, HOME: home, ...o.env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', rej);
    child.on('close', (code) => {
      rmSync(home, { recursive: true, force: true });
      res({ stdout, stderr, code: code ?? -1, ms: performance.now() - t0 });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(o.stdin ?? '');
  });
}
