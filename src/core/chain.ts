import { spawn } from 'node:child_process';

export const CHAIN_TIMEOUT_MS = 2000;
export const CHAIN_MAX_OUTPUT = 65536;

/**
 * Run the user's own statusline command (`sh -c`), feed it `stdin`, and return what it printed.
 * Never rejects and never outlives `timeoutMs`: on timeout the whole process group is SIGKILLed and
 * `ok` is false. Output is capped at CHAIN_MAX_OUTPUT bytes (the rest is drained and dropped).
 */
export function runChained(
  command: string,
  stdin: string,
  o: { timeoutMs?: number; cwd?: string } = {},
): Promise<{ output: string; ok: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let pid: number | undefined;

    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ output: Buffer.concat(chunks).subarray(0, CHAIN_MAX_OUTPUT).toString('utf8'), ok });
    };
    const killGroup = (): void => {
      if (pid === undefined) return;
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already gone */ }
    };

    try {
      const child = spawn('sh', ['-c', command], { detached: true, stdio: ['pipe', 'pipe', 'ignore'], cwd: o.cwd });
      pid = child.pid;
      child.on('error', () => { killGroup(); finish(false); });
      child.stdout.on('data', (d: Buffer) => {
        if (size < CHAIN_MAX_OUTPUT) chunks.push(d);
        size += d.length;
      });
      child.stdout.on('error', () => {});
      child.stdin.on('error', () => {}); // EPIPE: the command did not read its stdin
      child.on('close', (code) => finish(code === 0));
      timer = setTimeout(() => { killGroup(); finish(false); }, o.timeoutMs ?? CHAIN_TIMEOUT_MS);
      child.stdin.end(stdin);
    } catch {
      killGroup();
      finish(false);
    }
  });
}
