import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType } from 'node:sqlite';

export type Db = DatabaseSyncType;
type Ctor = new (path: string) => DatabaseSyncType;

let cached: Ctor | undefined;

/**
 * Load node:sqlite with the ExperimentalWarning suppressed (it would pollute
 * hook/statusline output). Only that one warning type is dropped, and only
 * while the require runs. createRequire avoids a hoisted static import.
 */
export function loadDatabaseSync(): Ctor {
  if (cached) return cached;
  const orig = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    const type = typeof rest[0] === 'string' ? rest[0] : (rest[0] as { type?: string } | undefined)?.type;
    if (type === 'ExperimentalWarning' || (w instanceof Error && w.name === 'ExperimentalWarning')) return;
    return (orig as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    const req = createRequire(import.meta.url);
    cached = (req('node:sqlite') as { DatabaseSync: Ctor }).DatabaseSync;
  } finally {
    process.emitWarning = orig;
  }
  return cached;
}
