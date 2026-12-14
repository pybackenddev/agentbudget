import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync,
  unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { OUR_COMMAND_RE } from '../meta.js';
import { configPath } from './config.js';

/** What our statusline command does when the user has no/another statusLine. */
export type Mode = 'chain' | 'silent' | 'compact';
/** The user's statusLine object, stored verbatim (unknown keys such as refreshInterval survive). */
export interface PrevStatusLine { type: string; command: string; padding?: number; [k: string]: unknown }
export interface InstallState {
  version: 1;
  previousStatusLine: PrevStatusLine | null;
  backupPath: string | null;
  installedAt: number;
  /** Exact commands init wrote into settings.json (recognised as ours even if they stop matching OUR_COMMAND_RE). */
  commands?: string[];
}
export interface Plan {
  changed: boolean;
  next: Record<string, unknown>;
  state: InstallState | null;
  /** Human-readable line per change (for --dry-run); [] when `changed` is false. */
  actions: string[];
  /** Things we deliberately left alone. */
  warnings: string[];
}
export interface InstallOpts {
  cliPath: string; mode: Mode; nowSec: number; statusline: boolean; hook: boolean; state: InstallState | null;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const cmdOf = (v: unknown): string | null => (isObj(v) && typeof v.command === 'string' ? v.command : null);
/** The one ownership check: the precise OUR_COMMAND_RE, or an exact command init recorded in install.json. */
export function isOurCommand(c: unknown, state: InstallState | null): c is string {
  return typeof c === 'string' && (OUR_COMMAND_RE.test(c) || (state?.commands?.includes(c) ?? false));
}
const isOurHook = (c: string | null, st: InstallState | null): boolean => isOurCommand(c, st) && /\shook$/.test(c);

export function settingsPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.CLAUDE_CONFIG_DIR) return join(env.CLAUDE_CONFIG_DIR, 'settings.json');
  return join(env.HOME || homedir(), '.claude', 'settings.json');
}

export function statePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(configPath(env)), 'install.json');
}

/** `node "<cliPath>" <sub>`: the path is double-quoted for sh with \ " $ ` escaped. */
function command(cliPath: string, sub: string): string {
  const quoted = cliPath.replace(/[\\"$`]/g, '\\$&');
  return `node "${quoted}" ${sub}`;
}

function statusCommand(cliPath: string, mode: Mode): string {
  return command(cliPath, mode === 'compact' ? 'statusline' : `statusline --${mode}`);
}

function planStatusLine(next: Obj, o: InstallOpts, out: Plan): PrevStatusLine | null {
  const carried = o.state?.previousStatusLine ?? null;
  const want = statusCommand(o.cliPath, o.mode);
  const cur = next.statusLine;
  if (cur === undefined || cur === null) {
    next.statusLine = { type: 'command', command: want };
    out.actions.push(`add statusLine (${o.mode}): ${want}`);
    return null;
  }
  const curCmd = cmdOf(cur);
  if (isOurCommand(curCmd, o.state)) {
    if (curCmd !== want) {
      (cur as Obj).command = want;
      out.actions.push(`update statusLine command: ${want}`);
    }
    return carried;
  }
  if (isObj(cur) && cur.type === 'command' && curCmd !== null) {
    next.statusLine = { type: 'command', command: want };
    out.actions.push(`replace statusLine (${o.mode}); your previous one is saved and ${o.mode === 'chain' ? 'chained' : 'restored by uninstall'}: ${want}`);
    return structuredClone(cur) as PrevStatusLine;
  }
  out.warnings.push('statusLine has an unrecognised shape; left untouched');
  return carried;
}

function hookGroups(next: Obj): { hooks: Obj; groups: unknown[] } {
  if (next.hooks === undefined || next.hooks === null) next.hooks = {};
  if (!isObj(next.hooks)) throw new Error('settings "hooks" is not an object; refusing to modify it');
  const hooks = next.hooks;
  if (hooks.UserPromptSubmit === undefined || hooks.UserPromptSubmit === null) hooks.UserPromptSubmit = [];
  if (!Array.isArray(hooks.UserPromptSubmit)) throw new Error('settings "hooks.UserPromptSubmit" is not an array; refusing to modify it');
  return { hooks, groups: hooks.UserPromptSubmit };
}

function planHook(next: Obj, o: InstallOpts, out: Plan): void {
  const want = command(o.cliPath, 'hook');
  const { groups } = hookGroups(next);
  let found = false;
  for (const g of groups) {
    for (const h of isObj(g) && Array.isArray(g.hooks) ? g.hooks : []) {
      if (!isOurHook(cmdOf(h), o.state)) continue;
      found = true;
      if ((h as Obj).command !== want) {
        (h as Obj).command = want;
        out.actions.push(`update hook UserPromptSubmit command: ${want}`);
      }
    }
  }
  if (!found) {
    groups.push({ hooks: [{ type: 'command', command: want, timeout: 5 }] });
    out.actions.push(`add hook UserPromptSubmit: ${want}`);
  }
}

/**
 * Pure: compute the settings after installing. `o.state` is the existing install.json; when the current
 * statusLine is already ours, its `previousStatusLine` is carried over (never reset, never our own command).
 */
export function planInstall(current: Obj, o: InstallOpts): Plan {
  if (!isOurCommand(statusCommand(o.cliPath, o.mode), null) || !isOurHook(command(o.cliPath, 'hook'), null)) {
    throw new Error(`cli path ${o.cliPath} would produce commands that uninstall cannot recognise as ours`);
  }
  const next = structuredClone(current);
  const out: Plan = { changed: false, next, state: null, actions: [], warnings: [] };
  const previous = o.statusline ? planStatusLine(next, o, out) : (o.state?.previousStatusLine ?? null);
  if (o.hook) planHook(next, o, out);
  out.changed = out.actions.length > 0;
  const commands = new Set(o.state?.commands ?? []);
  if (o.statusline) commands.add(statusCommand(o.cliPath, o.mode));
  if (o.hook) commands.add(command(o.cliPath, 'hook'));
  out.state = {
    version: 1, previousStatusLine: previous, backupPath: o.state?.backupPath ?? null,
    installedAt: o.state?.installedAt ?? o.nowSec, commands: [...commands],
  };
  return out;
}

function pruneHooks(next: Obj, state: InstallState | null, out: Plan): void {
  const hooks = next.hooks;
  if (!isObj(hooks) || !Array.isArray(hooks.UserPromptSubmit)) return;
  const kept: unknown[] = [];
  for (const g of hooks.UserPromptSubmit) {
    if (!isObj(g) || !Array.isArray(g.hooks)) { kept.push(g); continue; }
    const rest = g.hooks.filter((h) => !isOurCommand(cmdOf(h), state));
    if (rest.length === g.hooks.length) { kept.push(g); continue; }
    out.actions.push('remove hook UserPromptSubmit');
    if (rest.length > 0) kept.push({ ...g, hooks: rest });
  }
  if (out.actions.length === 0) return;
  if (kept.length > 0) hooks.UserPromptSubmit = kept;
  else delete hooks.UserPromptSubmit;
  if (Object.keys(hooks).length === 0) delete next.hooks;
}

/** Pure: remove only entries that isOurCommand recognises and restore the user's previous statusLine. */
export function planUninstall(current: Obj, state: InstallState | null): Plan {
  const next = structuredClone(current);
  const out: Plan = { changed: false, next, state: null, actions: [], warnings: [] };
  if (isOurCommand(cmdOf(next.statusLine), state)) {
    if (state?.previousStatusLine) {
      next.statusLine = structuredClone(state.previousStatusLine);
      out.actions.push('restore your previous statusLine');
    } else {
      delete next.statusLine;
      out.actions.push('remove statusLine');
    }
  }
  pruneHooks(next, state, out);
  out.changed = out.actions.length > 0;
  return out;
}

function validState(v: unknown): InstallState | null {
  if (!isObj(v) || v.version !== 1 || typeof v.installedAt !== 'number') return null;
  if (v.backupPath !== null && typeof v.backupPath !== 'string') return null;
  const p = v.previousStatusLine;
  if (p !== null && !(isObj(p) && typeof p.type === 'string' && typeof p.command === 'string')) return null;
  if (v.commands !== undefined && !(Array.isArray(v.commands) && v.commands.every((c) => typeof c === 'string'))) return null;
  return v as unknown as InstallState;
}

/**
 * install.json is shared by every Claude config dir on this machine, so it is a map keyed by the resolved
 * settings.json path: `{ "version": 1, "installs": { "<settingsPath>": InstallState } }`. A state is only ever
 * read or replaced under its own key, so installing into config dir B never touches (or is mistaken for)
 * dir A's saved statusLine. `statusline --chain` resolves its key from CLAUDE_CONFIG_DIR/HOME at run time,
 * the same way Claude Code locates the settings.json that launched it.
 */
function readInstalls(env: NodeJS.ProcessEnv): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(readFileSync(statePath(env), 'utf8'));
    return isObj(v) && v.version === 1 && isObj(v.installs) ? v.installs : {};
  } catch {
    return {};
  }
}

const stateKey = (env: NodeJS.ProcessEnv): string => resolve(settingsPath(env));

/** The install state for THIS settings.json, or null if missing/corrupt/invalid/belongs to another dir. Never throws. */
export function readState(env: NodeJS.ProcessEnv = process.env): InstallState | null {
  return validState(readInstalls(env)[stateKey(env)]);
}

function atomicWrite(target: string, data: string, mode?: number): void {
  const tmp = join(dirname(target), `.${basename(target)}.agent-budget-tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmp, data, { flag: 'wx', mode: mode ?? 0o666 });
    if (mode !== undefined) chmodSync(tmp, mode); // umask must not narrow the original mode
    renameSync(tmp, target);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* nothing to clean */ }
    throw e;
  }
}

/** Atomically set (or, with null, remove) THIS settings.json's entry in install.json; other dirs' entries are kept. */
export function writeState(env: NodeJS.ProcessEnv, s: InstallState | null): void {
  const file = statePath(env);
  const installs = { ...readInstalls(env) };
  if (s === null) delete installs[stateKey(env)];
  else installs[stateKey(env)] = s;
  if (Object.keys(installs).length === 0) {
    try { unlinkSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify({ version: 1, installs }, null, 2) + '\n');
}

function serialize(next: Obj, original: string | null): string {
  const indent = original?.match(/^([ \t]+)"/m)?.[1] ?? '  ';
  const eol = original === null || original.endsWith('\n') ? '\n' : '';
  return JSON.stringify(next, null, indent) + eol;
}

/** Copy `bytes` to `<file>.agent-budget-bak-<nowSec>` (suffixed -1, -2... if taken); never overwrites. */
function writeBackup(file: string, bytes: Buffer, nowSec: number, mode: number): string {
  for (let i = 0; ; i++) {
    const path = `${file}.agent-budget-bak-${nowSec}${i === 0 ? '' : `-${i}`}`;
    let fd: number;
    try {
      fd = openSync(path, 'wx', mode);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST' && i < 1000) continue;
      throw e;
    }
    try { writeSync(fd, bytes); } finally { closeSync(fd); }
    chmodSync(path, mode);
    return path;
  }
}

function changedError(file: string): Error {
  return new Error(`${file} changed since it was read (another editor, Claude Code or a concurrent init/uninstall); nothing was written. Re-run the command.`);
}

/** Current bytes of `target`, or null if it does not exist. */
function readIfExists(target: string): Buffer | null {
  try {
    return readFileSync(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

const sameBytes = (a: Buffer | null, b: Buffer | null): boolean => (a === null || b === null ? a === b : a.equals(b));

/**
 * Write `plan.next` to `file`: timestamped byte-identical backup first (abort, file untouched, if that
 * fails), then temp file + rename, keeping the file mode and indentation. A symlinked file is written through.
 *
 * `o.expected` = the exact bytes the plan was built from (null = the file did not exist). The file is compared
 * with it before the backup is taken and again immediately before the rename; on any difference this throws
 * with nothing written (a backup made in between is removed again). Without `expected`, the bytes read here
 * are used, which only guards the narrow window inside this call.
 */
export function applyPlan(file: string, plan: Plan, o: { nowSec: number; expected?: Buffer | null }): { backupPath: string | null } {
  if (!plan.changed) return { backupPath: null };
  const target = existsSync(file) ? realpathSync(file) : file;
  const bytes = readIfExists(target);
  const expected = o.expected === undefined ? bytes : o.expected;
  if (!sameBytes(bytes, expected)) throw changedError(file);
  if (bytes === null) {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) throw changedError(file);
    atomicWrite(file, serialize(plan.next, null));
    return { backupPath: null };
  }
  const mode = statSync(target).mode & 0o777;
  const backupPath = writeBackup(file, bytes, o.nowSec, mode);
  if (!sameBytes(readIfExists(target), bytes)) {
    try { unlinkSync(backupPath); } catch { /* best effort: the backup is only a copy of stale bytes */ }
    throw changedError(file);
  }
  atomicWrite(target, serialize(plan.next, bytes.toString('utf8')), mode);
  return { backupPath };
}
