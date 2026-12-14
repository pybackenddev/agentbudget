import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { logError } from './core/log.js';
import { realIo, type CommandFn, type Io } from './io.js';
import { BIN_NAME } from './meta.js';

const COMMANDS: Record<string, () => Promise<{ default: CommandFn }>> = {
  statusline: () => import('./commands/statusline.js'),
  snapshot: () => import('./commands/snapshot.js'),
  hook: () => import('./commands/hook.js'),
  init: () => import('./commands/init.js'),
  uninstall: () => import('./commands/uninstall.js'),
  mcp: () => import('./commands/mcp.js'),
  forecast: () => import('./commands/forecast.js'),
  config: () => import('./commands/config.js'),
};

/**
 * Interactive / long-running, non-hot-path commands: a failure is reported to the user (stderr, exit 1) and logged.
 * Every other command is a host-agent hot path: main() lets it reject and the entry point maps that to a
 * silent exit 0 (fail open).
 */
const REPORTED = new Set(['init', 'uninstall', 'mcp', 'forecast', 'config']);

const USAGE = `usage: ${BIN_NAME} <command> [options]\ncommands: ${Object.keys(COMMANDS).join(', ')}\n`;

export async function main(argv: string[], io: Io): Promise<number> {
  const name = argv[0];
  const load = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!load) {
    io.stderr(USAGE);
    return 2;
  }
  if (!REPORTED.has(name!)) return (await load()).default(argv.slice(1), io);
  try {
    return await (await load()).default(argv.slice(1), io);
  } catch (e) {
    logError(e, name!, io.env);
    io.stderr(`${BIN_NAME} ${name}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
}

function isEntry(): boolean {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isEntry()) {
  main(process.argv.slice(2), realIo()).then(
    (code) => { process.exitCode = code; },
    () => { process.exitCode = 0; },
  );
}
