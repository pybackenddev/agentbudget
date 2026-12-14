import { nowSec } from '../core/clock.js';
import { buildReport } from '../core/budget.js';
import { loadConfig } from '../core/config.js';
import { formatBudgetLine, formatForecastTable } from '../core/format.js';
import { defaultDbPath, openLedger } from '../core/ledger.js';
import type { Agent } from '../core/types.js';
import { forecastView } from '../core/views.js';
import type { CommandFn } from '../io.js';
import { BIN_NAME } from '../meta.js';

const USAGE = `usage: ${BIN_NAME} forecast [--agent claude-code|opencode] [--json | --line]\n`;
const AGENTS: readonly string[] = ['claude-code', 'opencode'];

interface Opts { agent?: Agent; format: 'table' | 'json' | 'line' }

/** null on any unknown flag, a bad/missing --agent value, a stray argument or --json together with --line. */
function parseArgs(args: string[]): Opts | null {
  const o: Opts = { format: 'table' };
  let json = false;
  let line = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') json = true;
    else if (a === '--line') line = true;
    else if (a === '--agent' || a.startsWith('--agent=')) {
      const v = a === '--agent' ? args[++i] : a.slice('--agent='.length);
      if (v === undefined || !AGENTS.includes(v)) return null;
      o.agent = v as Agent;
    } else return null;
  }
  if (json && line) return null;
  o.format = json ? 'json' : line ? 'line' : 'table';
  return o;
}

/**
 * `agent-budget forecast`: table (default), `--json` (the stable forecastView) or `--line` (the context line).
 * Read-only. A bad flag is exit 2; a ledger failure rejects and main() reports it (exit 1), since this is
 * an interactive command, not a host-agent hot path.
 */
const forecast: CommandFn = async (args, io) => {
  const o = parseArgs(args);
  if (!o) {
    io.stderr(USAGE);
    return 2;
  }
  const { config, error } = loadConfig(io.env);
  if (error) io.stderr(`${BIN_NAME} forecast: config error, using defaults (no hard caps or budgets): ${error}\n`);
  const ledger = openLedger(defaultDbPath(io.env));
  let report;
  try {
    report = buildReport(ledger, config, nowSec(io.env), { agent: o.agent });
  } finally {
    ledger.close();
  }
  if (o.format === 'json') io.stdout(JSON.stringify(forecastView(report)) + '\n');
  else if (o.format === 'line') {
    const line = formatBudgetLine(report, config.warnAtPercent);
    if (line) io.stdout(line + '\n');
  } else io.stdout(formatForecastTable(report) + '\n');
  return 0;
};

export default forecast;
