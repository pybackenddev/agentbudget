import { pathToFileURL } from 'node:url';
import { realpathSync } from 'node:fs';
import { realIo, type CommandFn, type Io } from './io.js';

const COMMANDS: Record<string, () => Promise<{ default: CommandFn }>> = {
  statusline: () => import('./commands/statusline.js'),
  snapshot: () => import('./commands/snapshot.js'),
  hook: () => import('./commands/hook.js'),
};

const USAGE = `usage: agent-budget <command> [options]\ncommands: ${Object.keys(COMMANDS).join(', ')}\n`;

export async function main(argv: string[], io: Io): Promise<number> {
  const name = argv[0];
  const load = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!load) {
    io.stderr(USAGE);
    return 2;
  }
  return (await load()).default(argv.slice(1), io);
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
