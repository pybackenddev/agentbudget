import { runChained } from '../core/chain.js';
import { nowSec } from '../core/clock.js';
import { defaultDbPath, openLedger } from '../core/ledger.js';
import { logError, runGuarded } from '../core/log.js';
import { isOurCommand, readState } from '../core/settings.js';
import { compactLine, ingestStatusline, parseStatusline, type ParsedStatusline } from '../core/statusline.js';
import type { CommandFn, Io } from '../io.js';
import { HOOK_BUSY_MS } from './hook.js';

function ingest(p: ParsedStatusline, io: Io): void {
  // Same short deadline as the hook: a locked ledger must not delay the user's chained statusline for seconds.
  const l = openLedger(defaultDbPath(io.env), { busyMs: HOOK_BUSY_MS });
  try {
    ingestStatusline(l, p, nowSec(io.env));
  } finally {
    l.close();
  }
}

/**
 * The user's original statusline command from install.json, for THIS settings.json only (readState is keyed
 * by the settings path resolved from CLAUDE_CONFIG_DIR/HOME); never one of ours (would recurse).
 */
function previousCommand(io: Io): string | null {
  const st = readState(io.env);
  const c = st?.previousStatusLine?.command;
  return c && !isOurCommand(c, st) ? c : null;
}

/** --chain: record first (failures only logged), then show the user's own statusline, else our compact line. */
async function chain(raw: string, p: ParsedStatusline | null, io: Io): Promise<void> {
  if (p) {
    try { ingest(p, io); } catch (e) { logError(e, 'statusline-ingest', io.env); }
  } else if (raw.trim() !== '') {
    logError(new Error('unparseable statusline input'), 'statusline', io.env);
  }
  const prev = previousCommand(io);
  const res = prev === null ? null : await runChained(prev, raw);
  if (res?.ok && res.output.trim() !== '') { io.stdout(res.output); return; }
  const line = p ? compactLine(p) : '';
  if (line) io.stdout(line + '\n');
}

/** Claude Code statusline command: print a compact line, ingest stdin JSON. Always exits 0. */
const statusline: CommandFn = (args, io) =>
  runGuarded(
    async () => {
      const raw = await io.stdin();
      if (args.includes('--chain')) {
        await chain(raw, parseStatusline(raw), io);
        return 0;
      }
      if (raw.trim() === '') return 0;
      const p = parseStatusline(raw);
      if (!p) {
        logError(new Error('unparseable statusline input'), 'statusline', io.env);
        return 0;
      }
      if (!args.includes('--silent')) {
        const line = compactLine(p);
        if (line) io.stdout(line + '\n');
      }
      ingest(p, io);
      return 0;
    },
    { ctx: 'statusline', env: io.env },
  );

export default statusline;
