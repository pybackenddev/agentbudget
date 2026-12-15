import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { nowSec } from '../core/clock.js';
import { applyPlan, isOurCommand, planInstall, planUninstall, readState, settingsPath, writeState, type InstallState, type Mode, type Plan } from '../core/settings.js';
import type { CommandFn, Io } from '../io.js';
import { BIN_NAME, PKG_NAME } from '../meta.js';

const USAGE =
  `usage: ${BIN_NAME} init [--dry-run] [--silent | --chain | --no-statusline] [--no-hook] [--yes]\n` +
  `       ${BIN_NAME} uninstall [--dry-run]\n`;

function parseFlags(args: string[], allowed: readonly string[]): Set<string> | null {
  const set = new Set<string>();
  for (const a of args) {
    if (!allowed.includes(a)) return null;
    set.add(a);
  }
  return set;
}

class UserError extends Error {}

/**
 * Read settings.json as an object. Missing → {} with `bytes` null. Anything else that is not a JSON object is
 * refused. `bytes` are the exact bytes the plan is built from; applyPlan re-checks the file against them.
 */
function readSettings(file: string): { settings: Record<string, unknown>; bytes: Buffer | null } {
  if (!existsSync(file)) return { settings: {}, bytes: null };
  let bytes: Buffer;
  try {
    bytes = readFileSync(file);
  } catch (e) {
    throw new UserError(`cannot read ${file}: ${e instanceof Error ? e.message : String(e)}. Nothing was changed.`);
  }
  let v: unknown;
  try {
    v = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    throw new UserError(`${file} is not valid JSON (${e instanceof Error ? e.message : String(e)}). Fix or remove it, then re-run; nothing was changed.`);
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) {
    throw new UserError(`${file} is not a JSON object (it is valid JSON, but a settings file must be { ... }). Nothing was changed.`);
  }
  return { settings: v as Record<string, unknown>, bytes };
}

function cliPathOf(): string {
  const p = process.argv[1];
  if (!p) throw new UserError(`cannot determine the ${BIN_NAME} CLI path (process.argv[1] is empty)`);
  return realpathSync(p);
}

/** Existing mode if our statusLine is already installed, else chain when the user has one, else compact. */
function pickMode(cur: Record<string, unknown>, flags: Set<string>, state: InstallState | null): Mode {
  if (flags.has('--silent')) return 'silent';
  if (flags.has('--chain')) return 'chain';
  const c = (cur.statusLine as { command?: unknown } | undefined)?.command;
  if (isOurCommand(c, state)) return c.endsWith(' --silent') ? 'silent' : c.endsWith(' --chain') ? 'chain' : 'compact';
  return cur.statusLine === undefined || cur.statusLine === null ? 'compact' : 'chain';
}

function report(io: Io, plan: Plan, dry: boolean, file: string, done: string): void {
  for (const w of plan.warnings) io.stderr(`warning: ${w}\n`);
  if (!plan.changed) { io.stdout(`${done}\n`); return; }
  io.stdout(`${dry ? 'dry run: would change' : 'changed'} ${file}:\n${plan.actions.map((a) => `  - ${a}\n`).join('')}`);
}

/** Backup + atomic write of settings, then install.json (only after settings succeeded). */
function commitInstall(io: Io, file: string, plan: Plan, o: { now: number; expected: Buffer | null }): void {
  const { backupPath } = applyPlan(file, plan, { nowSec: o.now, expected: o.expected });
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
      `${BIN_NAME} is running from the npx cache (${cliPath}), which can be evicted and would break the installed hooks.\n` +
      `Install it globally first (npm i -g ${PKG_NAME}) and run \`${BIN_NAME} init\`, or pass --yes to install anyway. Nothing was changed.\n`,
    );
    return 1;
  }
  const { settings: current, bytes } = readSettings(file);
  const now = nowSec(io.env);
  const state = readState(io.env);
  const plan = planInstall(current, {
    cliPath, mode: pickMode(current, flags, state), nowSec: now, statusline: !flags.has('--no-statusline'),
    hook: !flags.has('--no-hook'), state,
  });
  report(io, plan, dry, file, `already installed (${file} unchanged)`);
  if (dry || !plan.changed) return 0;
  commitInstall(io, file, plan, { now, expected: bytes });
  return 0;
};

/** `agent-budget uninstall`: remove our entries and restore the user's previous statusLine. */
export const runUninstall: CommandFn = async (args, io) => {
  const flags = parseFlags(args, ['--dry-run']);
  if (!flags) { io.stderr(USAGE); return 2; }
  const dry = flags.has('--dry-run');
  const file = settingsPath(io.env);
  const { settings, bytes } = readSettings(file);
  const plan = planUninstall(settings, readState(io.env));
  report(io, plan, dry, file, `nothing to uninstall (no ${BIN_NAME} entries found)`);
  if (dry) return 0;
  if (plan.changed) {
    const { backupPath } = applyPlan(file, plan, { nowSec: nowSec(io.env), expected: bytes });
    if (backupPath) io.stdout(`backup: ${backupPath}\n`);
  }
  writeState(io.env, null);
  return 0;
};

export default runInit;
