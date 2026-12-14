import { nowSec } from '../core/clock.js';
import { configPath, loadConfig } from '../core/config.js';
import { runHook } from '../core/hook.js';
import { defaultDbPath, openLedger } from '../core/ledger.js';
import { errorLogPath, runGuarded } from '../core/log.js';
import type { CommandFn } from '../io.js';
import { BIN_NAME } from '../meta.js';

/** The hook is on every prompt: never wait long on a locked ledger, fail open instead. */
export const HOOK_BUSY_MS = 750;

/** Claude Code UserPromptSubmit hook. Allows (exit 0, no output) on every internal error unless onFailure is "block". */
const hook: CommandFn = async (_args, io) => {
  // Read onFailure in its own guarded call: a broken config must still yield the default "allow".
  const onFailure = await runGuarded(
    async () => (loadConfig(io.env).config.onFailure === 'block' ? 2 : 0),
    { ctx: 'hook-config', env: io.env, onError: 0 },
  );
  let failed = false;
  const code = await runGuarded(
    async () => {
      failed = true; // cleared on every normal return; still set when anything below throws
      const raw = await io.stdin();
      const { config } = loadConfig(io.env);
      const ledger = openLedger(defaultDbPath(io.env), { busyMs: HOOK_BUSY_MS });
      let res;
      try {
        res = runHook(raw, { ledger, config, nowSec: nowSec(io.env), configPath: configPath(io.env) });
      } finally {
        ledger.close();
      }
      if (res.stdout) io.stdout(res.stdout);
      if (res.stderr) io.stderr(res.stderr);
      failed = false;
      return res.exitCode;
    },
    { ctx: 'hook', env: io.env, onError: onFailure },
  );
  // The one fail-closed path (user opted into onFailure "block") must say why; fail-open stays silent.
  if (failed && code === 2) io.stderr(`${BIN_NAME}: internal error, prompt blocked (onFailure is "block"). Details: ${errorLogPath(io.env)}\n`);
  return code;
};

export default hook;
