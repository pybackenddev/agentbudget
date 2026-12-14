import { nowSec } from '../core/clock.js';
import { defaultDbPath, openLedger } from '../core/ledger.js';
import { logError, runGuarded } from '../core/log.js';
import { compactLine, ingestStatusline, parseStatusline } from '../core/statusline.js';
import type { CommandFn } from '../io.js';

/** Claude Code statusline command: print a compact line, ingest stdin JSON. Always exits 0. */
const statusline: CommandFn = (args, io) =>
  runGuarded(
    async () => {
      const raw = await io.stdin();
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
      const l = openLedger(defaultDbPath(io.env));
      try {
        ingestStatusline(l, p, nowSec(io.env));
      } finally {
        l.close();
      }
      return 0;
    },
    { ctx: 'statusline', env: io.env },
  );

export default statusline;
