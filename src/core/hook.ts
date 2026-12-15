import { findHardCapBreach, buildReport } from './budget.js';
import type { Config } from './config.js';
import { formatBudgetLine } from './format.js';
import type { Ledger } from './ledger.js';
import { BIN_NAME } from '../meta.js';

export interface HookResult { exitCode: 0 | 2; stdout: string; stderr: string }

const ALLOW: HookResult = { exitCode: 0, stdout: '', stderr: '' };

function parseEvent(raw: string): { sessionId: string | undefined } | null {
  let j: unknown;
  try {
    j = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  if (o.hook_event_name !== 'UserPromptSubmit') return null;
  return { sessionId: typeof o.session_id === 'string' && o.session_id !== '' ? o.session_id : undefined };
}

/**
 * Claude Code `UserPromptSubmit` logic. Pure given the ledger: injects the budget line, or blocks (exit 2)
 * only when the user set an explicit hard cap that is reached. Malformed or foreign input is allowed.
 */
export function runHook(
  rawStdin: string,
  d: { ledger: Ledger; config: Config; nowSec: number; configPath?: string },
): HookResult {
  const ev = parseEvent(rawStdin);
  if (!ev) return ALLOW;
  const report = buildReport(d.ledger, d.config, d.nowSec, { agent: 'claude-code', sessionId: ev.sessionId });
  const breach = findHardCapBreach(report);
  if (breach) {
    const where = d.configPath ?? `the ${BIN_NAME} config`;
    return { exitCode: 2, stdout: '', stderr: `${BIN_NAME}: hard cap reached (${breach.message}). Raise or remove hardCaps in ${where} to continue.\n` };
  }
  const line = formatBudgetLine(report, d.config.warnAtPercent);
  if (line === '') return ALLOW;
  const out = { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: line } };
  return { exitCode: 0, stdout: JSON.stringify(out), stderr: '' };
}
