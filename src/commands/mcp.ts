import { nowSec } from '../core/clock.js';
import { loadConfig } from '../core/config.js';
import { defaultDbPath, openLedger } from '../core/ledger.js';
import { logError } from '../core/log.js';
import { loadDatabaseSync } from '../core/sqlite.js';
import type { CommandFn } from '../io.js';

/** Call `cb` once when the client has gone: stdin ended OR was closed/destroyed without a clean end (the SDK transport watches neither). */
export function onStdinGone(stdin: NodeJS.EventEmitter, cb: () => void): void {
  stdin.once('end', cb);
  stdin.once('close', cb);
}

/**
 * `agent-budget mcp`: serve the read-only budget tools over stdio. stdout carries ONLY protocol frames; every
 * diagnostic goes to errors.log/stderr. The SDK is imported here, lazily, so the hot paths never load it.
 * A startup failure rejects (main() reports it, exit 1); tool failures become MCP error results instead.
 */
const mcp: CommandFn = async (_args, io) => {
  loadDatabaseSync(); // fail at startup (not on the first call) if node:sqlite is missing; also installs the warning filter
  const [{ StdioServerTransport }, { createMcpServer }] = await Promise.all([
    import('@modelcontextprotocol/sdk/server/stdio.js'),
    import('../mcp/server.js'),
  ]);
  const server = createMcpServer({
    openLedger: () => openLedger(defaultDbPath(io.env)),
    config: () => loadConfig(io.env).config,
    now: () => nowSec(io.env),
    onError: (e, ctx) => logError(e, ctx, io.env),
  });
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = resolve;
    onStdinGone(process.stdin, resolve); // the client hung up
  });
  await server.connect(new StdioServerTransport());
  await closed;
  await server.close().catch(() => {});
  return 0;
};

export default mcp;
