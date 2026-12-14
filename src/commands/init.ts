import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { nowSec } from '../core/clock.js';
import { applyPlan, planInstall, planUninstall, readState, settingsPath, writeState, type Mode, type Plan } from '../core/settings.js';
import type { CommandFn, Io } from '../io.js';

const USAGE =
  'usage: agent-budget init [--dry-run] [--silent | --chain | --no-statusline] [--no-hook] [--yes]\n' +
  '       agent-budget uninstall [--dry-run]\n';

function parseFlags(args: string[], allowed: readonly string[]): Set<string> | null {
  const set = new Set<string>();
  for (const a of args) {
    if (!allowed.includes(a)) return null;
    set.add(a);
  }
  return set;
}

class UserError extends Error {}

/** Read settings.json as an object. Missing → {}. Anything else that is not a JSON object is refused. */
function readSettings(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    throw new UserError(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`);
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new UserError(`${file} is not valid JSON (${e instanceof Error ? e.message : String(e)}). Fix or remove it, then re-run; nothing was changed.`);
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new UserError(`${file} is not a JSON object (it is valid JSON, but a settings file must be { ... }). Nothing was changed.`);
  }
  return v as Record<string, unknown>;
}

function cliPathOf(): string {
  const p = process.argv[1];
  if (!p) throw new UserError('cannot determine the agent-budget CLI path (process.argv[1] is empty)');
  return realpathSync(p);
}

/** Existing mode if our statusLine is already installed, else chain when the user has one, else compact. */
function pickMode(cur: Record<string, unknown>, flags: Set<string>): Mode {
  if (flags.has('--silent')) return 'silent';
  if (flags.has('--chain')) return 'chain';
  const c = (cur.statusLine as { command?: unknown } | undefined)?.command;
  if (typeof c === 'string' && /agent-budget|dist\/cli\.js/.test(c)) {
    return /statusline\s+--silent\s*$/.test(c) ? 'silent' : /statusline\s+--chain\s*$/.test(c) ? 'chain' : 'compact';
  }
  return cur.statusLine === undefined || cur.statusLine === null ? 'compact' : 'chain';
}

function report(io: Io, plan: Plan, dry: boolean, file: string, done: string): void {
  for (const w of plan.warnings) io.stderr(`warning: ${w}\n`);
  if (!plan.changed) { io.stdout(`${done}\n`); return; }
  io.stdout(`${dry ? 'dry run: would change' : 'changed'} ${file}:\n${plan.actions.map((a) => `  - ${a}\n`).join('')}`);
}

/** Backup + atomic write of settings, then install.json (only after settings succeeded). */
function commitInstall(io: Io, file: string, plan: Plan, now: number): void {
  const { backupPath } = applyPlan(file, plan, { nowSec: now });
  try {
    writeState(io.env, { ...plan.state!, backupPath: backupPath ?? plan.state!.backupPath });
  } catch (e) {
    throw new Error(
      `settings were updated but install.json could not be saved (${e instanceof Error ? e.message : String(e)}). ` +
      `Your original settings are in ${backupPath ?? 'no backup (the file did not exist)'}.`,
    );
  }
  if (backupPath) io.stdout(`backup: ${backupPath}\n`);
}

/** `agent-budget init`. Exit 0 ok, 1 refused/failed (stderr explains), 2 bad usage. */
export const runInit: CommandFn = async (args, io) => {
  const flags = parseFlags(args, ['--dry-run', '--silent', '--chain', '--no-statusline', '--no-hook', '--yes']);
  const exclusive = ['--silent', '--chain', '--no-statusline'].filter((f) => flags?.has(f));
  if (!flags || exclusive.length > 1) { io.stderr(USAGE); return 2; }
  const dry = flags.has('--dry-run');
  const file = settingsPath(io.env);
  const cliPath = cliPathOf();
  if (cliPath.includes('/_npx/') && !flags.has('--yes')) {
    io.stderr(
      `agent-budget is running from the npx cache (${cliPath}), which can be evicted and would break the installed hooks.\n` +
      'Install it globally first (npm i -g agent-budget) and run `agent-budget init`, or pass --yes to install anyway. Nothing was changed.\n',
    );
    return 1;
  }
  const current = readSettings(file);
  const now = nowSec(io.env);
  const plan = planInstall(current, {
    cliPath, mode: pickMode(current, flags), nowSec: now, statusline: !flags.has('--no-statusline'),
    hook: !flags.has('--no-hook'), state: readState(io.env),
  });
  report(io, plan, dry, file, `already installed (${file} unchanged)`);
  if (dry || !plan.changed) return 0;
  commitInstall(io, file, plan, now);
  return 0;
};

/** `agent-budget uninstall`: remove our entries and restore the user's previous statusLine. */
export const runUninstall: CommandFn = async (args, io) => {
  const flags = parseFlags(args, ['--dry-run']);
  if (!flags) { io.stderr(USAGE); return 2; }
  const dry = flags.has('--dry-run');
  const file = settingsPath(io.env);
  const plan = planUninstall(readSettings(file), readState(io.env));
  report(io, plan, dry, file, 'nothing to uninstall (no agent-budget entries found)');
  if (dry) return 0;
  if (plan.changed) {
    const { backupPath } = applyPlan(file, plan, { nowSec: nowSec(io.env) });
    if (backupPath) io.stdout(`backup: ${backupPath}\n`);
  }
  writeState(io.env, null);
  return 0;
};

export default runInit;
