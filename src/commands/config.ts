import { configPath, loadConfig } from '../core/config.js';
import type { CommandFn } from '../io.js';
import { BIN_NAME } from '../meta.js';

const USAGE = `usage: ${BIN_NAME} config path | show\n`;

/** `config path` prints the config file location; `config show` prints the effective config (load errors go to stderr). */
const config: CommandFn = async (args, io) => {
  if (args.length === 1 && args[0] === 'path') {
    io.stdout(configPath(io.env) + '\n');
    return 0;
  }
  if (args.length === 1 && args[0] === 'show') {
    const { config: c, error } = loadConfig(io.env);
    if (error) io.stderr(`${BIN_NAME} config: ${error}\nshowing defaults instead\n`);
    io.stdout(JSON.stringify(c, null, 2) + '\n');
    return 0;
  }
  io.stderr(USAGE);
  return 2;
};

export default config;
