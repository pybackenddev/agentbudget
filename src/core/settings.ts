import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync,
  unlinkSync, writeFileSync, writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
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
const isOurs = (c: string | null): c is string => c !== null && OUR_COMMAND_RE.test(c);
const isOurHook = (c: string | null): boolean => isOurs(c) && /\s+hook\b/.test(c);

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
  if (isOurs(curCmd)) {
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
      if (!isOurHook(cmdOf(h))) continue;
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
  if (!isOurs(statusCommand(o.cliPath, o.mode)) || !isOurHook(command(o.cliPath, 'hook'))) {
    throw new Error(`cli path ${o.cliPath} would produce commands that uninstall cannot recognise as ours`);
  }
  const next = structuredClone(current);
  const out: Plan = { changed: false, next, state: null, actions: [], warnings: [] };
  const previous = o.statusline ? planStatusLine(next, o, out) : (o.state?.previousStatusLine ?? null);
  if (o.hook) planHook(next, o, out);
  out.changed = out.actions.length > 0;
  out.state = {
    version: 1, previousStatusLine: previous, backupPath: o.state?.backupPath ?? null,
    installedAt: o.state?.installedAt ?? o.nowSec,
  };
  return out;
}

function pruneHooks(next: Obj, out: Plan): void {
  const hooks = next.hooks;
  if (!isObj(hooks) || !Array.isArray(hooks.UserPromptSubmit)) return;
  const kept: unknown[] = [];
  for (const g of hooks.UserPromptSubmit) {
    if (!isObj(g) || !Array.isArray(g.hooks)) { kept.push(g); continue; }
    const rest = g.hooks.filter((h) => !isOurs(cmdOf(h)));
    if (rest.length === g.hooks.length) { kept.push(g); continue; }
    out.actions.push('remove hook UserPromptSubmit');
    if (rest.length > 0) kept.push({ ...g, hooks: rest });
  }
  if (out.actions.length === 0) return;
  if (kept.length > 0) hooks.UserPromptSubmit = kept;
  else delete hooks.UserPromptSubmit;
  if (Object.keys(hooks).length === 0) delete next.hooks;
}

/** Pure: remove only entries matching OUR_COMMAND_RE and restore the user's previous statusLine. */
export function planUninstall(current: Obj, state: InstallState | null): Plan {
  const next = structuredClone(current);
  const out: Plan = { changed: false, next, state: null, actions: [], warnings: [] };
  if (isOurs(cmdOf(next.statusLine))) {
    if (state?.previousStatusLine) {
      next.statusLine = structuredClone(state.previousStatusLine);
      out.actions.push('restore your previous statusLine');
    } else {
      delete next.statusLine;
      out.actions.push('remove statusLine');
    }
  }
  pruneHooks(next, out);
  out.changed = out.actions.length > 0;
  return out;
}

function validState(v: unknown): InstallState | null {
  if (!isObj(v) || v.version !== 1 || typeof v.installedAt !== 'number') return null;
  if (v.backupPath !== null && typeof v.backupPath !== 'string') return null;
  const p = v.previousStatusLine;
  if (p !== null && !(isObj(p) && typeof p.type === 'string' && typeof p.command === 'string')) return null;
  return v as unknown as InstallState;
}

/** The existing install.json, or null if missing/corrupt/invalid. Never throws. */
export function readState(env: NodeJS.ProcessEnv = process.env): InstallState | null {
  try {
    return validState(JSON.parse(readFileSync(statePath(env), 'utf8')));
  } catch {
    return null;
  }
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

/** Atomically write install.json; null deletes it. Called AFTER applyPlan succeeded. */
export function writeState(env: NodeJS.ProcessEnv, s: InstallState | null): void {
  const file = statePath(env);
  if (s === null) {
    try { unlinkSync(file); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  atomicWrite(file, JSON.stringify(s, null, 2) + '\n');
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

/**
 * Write `plan.next` to `file`: timestamped byte-identical backup first (abort, file untouched, if that
 * fails), then temp file + rename, keeping the file mode and indentation. A symlinked file is written through.
 */
export function applyPlan(file: string, plan: Plan, o: { nowSec: number }): { backupPath: string | null } {
  if (!plan.changed) return { backupPath: null };
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    atomicWrite(file, serialize(plan.next, null));
    return { backupPath: null };
  }
  const target = realpathSync(file);
  const bytes = readFileSync(target);
  const mode = statSync(target).mode & 0o777;
  const backupPath = writeBackup(file, bytes, o.nowSec, mode);
  if (!readFileSync(target).equals(bytes)) {
    throw new Error(`${file} changed while init was running; nothing was written (backup kept at ${backupPath}). Re-run init.`);
  }
  atomicWrite(target, serialize(plan.next, bytes.toString('utf8')), mode);
  return { backupPath };
}
