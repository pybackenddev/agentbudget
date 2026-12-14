import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { buildReport, type Report } from '../core/budget.js';
import type { Config } from '../core/config.js';
import type { Ledger } from '../core/ledger.js';
import type { Agent } from '../core/types.js';
import { BIN_NAME, PKG_VERSION } from '../meta.js';
import { forecastView, remainingView } from './views.js';

export interface McpDeps {
  openLedger: () => Ledger;
  config: () => Config;
  now: () => number;
  /** Called with the real error when a tool fails; the client only sees a short message. Must not throw. */
  onError?: (err: unknown, ctx: string) => void;
}

const AGENTS = ['claude-code', 'opencode'] as const satisfies readonly Agent[];

/** `.strict()`: an unknown argument is a clear tool error, never silently ignored. */
const INPUT = z
  .object({
    agent: z.enum(AGENTS).optional().describe('Limit the answer to one agent. Omit for every agent that has data.'),
    session_id: z.string().optional().describe('Report this session instead of the most recent one.'),
  })
  .strict();

type Input = z.infer<typeof INPUT>;
type ToolResult = { content: Array<{ type: 'text'; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean };

/** Open the ledger, build the report, close it again (also on error). Sees other processes' writes; leaks no handle. */
function report(deps: McpDeps, a: Input): Report {
  const ledger = deps.openLedger();
  try {
    // '' is "absent", never an explicit session (budget.ts treats an explicit id as "no fallback to another session").
    return buildReport(ledger, deps.config(), deps.now(), { agent: a.agent, sessionId: a.session_id || undefined });
  } finally {
    ledger.close();
  }
}

function tool<V extends object>(name: string, deps: McpDeps, view: (r: Report) => V): (a: Input) => ToolResult {
  return (a) => {
    try {
      const v = view(report(deps, a));
      return { content: [{ type: 'text', text: JSON.stringify(v) }], structuredContent: v as Record<string, unknown> };
    } catch (e) {
      try { deps.onError?.(e, `mcp:${name}`); } catch { /* logging must not turn a tool error into a crash */ }
      return { content: [{ type: 'text', text: `${name} failed: could not read the budget ledger (details in errors.log)` }], isError: true };
    }
  };
}

/** Read-only MCP server. Each call opens its own ledger handle and reloads the config. */
export function createMcpServer(deps: McpDeps): McpServer {
  const server = new McpServer({ name: BIN_NAME, version: PKG_VERSION });
  // Protocol-level errors (bad frames, transport failures) go to errors.log via the host's logger, never to stdout.
  server.server.onerror = (e) => {
    try { deps.onError?.(e, 'mcp:protocol'); } catch { /* logging must never crash the server */ }
  };
  const meta = { inputSchema: INPUT, annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false } };
  server.registerTool(
    'get_remaining_budget',
    {
      ...meta,
      title: 'Remaining budget',
      description:
        'Remaining budget per agent, each with its unit (percent of a plan window, or estimated USD). ' +
        'Figures are never combined across agents. An agent with no recorded data is omitted. ' +
        '`asOf` is the epoch-second time of the newest snapshot behind each agent\'s numbers; compare with `generatedAt` to judge staleness.',
    },
    tool('get_remaining_budget', deps, remainingView),
  );
  server.registerTool(
    'get_forecast',
    {
      ...meta,
      title: 'Budget forecast',
      description:
        'Burn rate and time until each budget limit is reached, per agent, with a status explaining missing data. ' +
        'Budgets with no limit or hard cap are omitted. ' +
        '`asOf` is the epoch-second time of the newest snapshot behind each agent\'s numbers; compare with `generatedAt` to judge staleness.',
    },
    tool('get_forecast', deps, forecastView),
  );
  return server;
}
