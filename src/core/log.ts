import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { nowSec } from './clock.js';
import { defaultDbPath } from './ledger.js';

const MAX_BYTES = 256 * 1024;

/** Where {@link logError} writes (next to the ledger). */
export function errorLogPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(defaultDbPath(env)), 'errors.log');
}

/** Append to errors.log in the data dir. Never throws. Caps the file at 256 KB (keeps the newest half). */
export function logError(err: unknown, ctx: string, env: NodeJS.ProcessEnv = process.env): void {
  try {
    const file = errorLogPath(env);
    mkdirSync(dirname(file), { recursive: true });
    const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
    appendFileSync(file, `${new Date(nowSec(env) * 1000).toISOString()} [${ctx}] ${msg}\n`);
    if (statSync(file).size > MAX_BYTES) {
      const buf = readFileSync(file);
      writeFileSync(file, buf.subarray(buf.length - MAX_BYTES / 2));
    }
  } catch {
    /* logging must never break the host agent */
  }
}

/** The one fail-open wrapper: catch -> logError -> return o.onError ?? 0. */
export async function runGuarded(
  fn: () => Promise<number>,
  o: { ctx: string; env?: NodeJS.ProcessEnv; onError?: number },
): Promise<number> {
  try {
    return await fn();
  } catch (e) {
    logError(e, o.ctx, o.env);
    return o.onError ?? 0;
  }
}
