import { nowSec } from '../core/clock.js';
import { defaultDbPath, openLedger } from '../core/ledger.js';
import { runGuarded } from '../core/log.js';
import type { Agent } from '../core/types.js';
import type { CommandFn } from '../io.js';
import { BIN_NAME } from '../meta.js';

const USAGE =
  `usage: ${BIN_NAME} snapshot --agent <claude-code|opencode> --session <id> --cost <usd> [--input-tokens n] [--output-tokens n] [--model m]\n`;
const AGENTS: readonly string[] = ['claude-code', 'opencode'];

function flags(args: string[]): Map<string, string> | null {
  const m = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const k = args[i]!;
    const v = args[i + 1];
    if (!k.startsWith('--') || v === undefined) return null;
    m.set(k.slice(2), v);
  }
  return m;
}

function num(v: string | undefined): number | null | undefined {
  if (v === undefined) return null;
  const n = Number(v);
  return v.trim() !== '' && Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Record a session-cost row (used by the OpenCode plugin and by hand). Exit 2 on bad arguments. */
const snapshot: CommandFn = async (args, io) => {
  const f = flags(args);
  const agent = f?.get('agent');
  const session = f?.get('session');
  const cost = num(f?.get('cost'));
  const inTok = num(f?.get('input-tokens'));
  const outTok = num(f?.get('output-tokens'));
  if (!f || !agent || !AGENTS.includes(agent) || !session || typeof cost !== 'number' || inTok === undefined || outTok === undefined) {
    io.stderr(USAGE);
    return 2;
  }
  return runGuarded(
    async () => {
      const l = openLedger(defaultDbPath(io.env));
      try {
        l.insert({
          ts: nowSec(io.env), agent: agent as Agent, kind: 'session-cost', sessionId: session,
          model: f.get('model') ?? null, costUsd: cost,
          inputTokens: inTok === null ? null : Math.round(inTok),
          outputTokens: outTok === null ? null : Math.round(outTok),
          fiveHourPct: null, fiveHourResetsAt: null, sevenDayPct: null, sevenDayResetsAt: null,
        });
      } finally {
        l.close();
      }
      return 0;
    },
    { ctx: 'snapshot', env: io.env, onError: 2 },
  );
};

export default snapshot;
