import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OUR_COMMAND_RE } from '../src/meta.js';
import {
  applyPlan, planInstall, planUninstall, readState, settingsPath, statePath, writeState,
  type InstallState, type Mode,
} from '../src/core/settings.js';

const CLI = '/x/dist/cli.js';
const OUR_STATUS = `node "${CLI}" statusline`;
const OUR_HOOK = `node "${CLI}" hook`;
const base = { cliPath: CLI, mode: 'compact' as Mode, nowSec: 1000, statusline: true, hook: true, state: null as InstallState | null };
const FOREIGN = { type: 'command', command: 'ccusage statusline', padding: 2 };
const clone = <T>(v: T): T => structuredClone(v);

describe('planInstall', () => {
  it('empty object {} → adds statusLine (mode compact) and hooks.UserPromptSubmit, changed true, state.previousStatusLine null', () => {
    const p = planInstall({}, base);
    expect(p.changed).toBe(true);
    expect(p.next.statusLine).toEqual({ type: 'command', command: OUR_STATUS });
    expect(p.next.hooks).toEqual({
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: OUR_HOOK, timeout: 5 }] }],
    });
    expect(p.state).toMatchObject({ version: 1, previousStatusLine: null, installedAt: 1000 });
  });

  it('existing foreign statusLine → mode chain, previousStatusLine preserved verbatim in state, statusLine.command is ours with "--chain"', () => {
    const cur = { statusLine: clone(FOREIGN) };
    const p = planInstall(cur, { ...base, mode: 'chain' });
    expect(p.state!.previousStatusLine).toEqual(FOREIGN);
    expect((p.next.statusLine as { command: string }).command).toBe(`${OUR_STATUS} --chain`);
    expect(OUR_COMMAND_RE.test((p.next.statusLine as { command: string }).command)).toBe(true);
    expect(cur).toEqual({ statusLine: FOREIGN }); // input not mutated
  });

  it('silent mode installs --silent', () => {
    const p = planInstall({}, { ...base, mode: 'silent' });
    expect((p.next.statusLine as { command: string }).command).toBe(`${OUR_STATUS} --silent`);
  });

  it('idempotent: planInstall on the output of planInstall → changed false, next deep-equals current', () => {
    for (const cur of [{}, { statusLine: clone(FOREIGN) }]) {
      const mode: Mode = 'statusLine' in cur ? 'chain' : 'compact';
      const first = planInstall(cur, { ...base, mode });
      const second = planInstall(first.next, { ...base, mode, state: first.state });
      expect(second.changed).toBe(false);
      expect(second.next).toEqual(first.next);
      expect(second.state).toEqual(first.state);
      expect(second.state?.previousStatusLine ?? null).toEqual('statusLine' in cur ? FOREIGN : null);
    }
  });

  it('foreign UserPromptSubmit hooks and unrelated top-level keys are deep-equal in next; our entry is appended', () => {
    const foreignGroup = { matcher: '', hooks: [{ type: 'command', command: 'echo hi', timeout: 3 }] };
    const cur = {
      permissions: { allow: ['Bash(ls)'] },
      env: { A: '1' },
      hooks: { UserPromptSubmit: [foreignGroup], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }] },
      somethingUnknown: [1, { a: null }],
    };
    const p = planInstall(clone(cur), base);
    const next = p.next as typeof cur;
    expect(next.permissions).toEqual(cur.permissions);
    expect(next.env).toEqual(cur.env);
    expect(next.somethingUnknown).toEqual(cur.somethingUnknown);
    expect(next.hooks.Stop).toEqual(cur.hooks.Stop);
    expect(next.hooks.UserPromptSubmit).toHaveLength(2);
    expect(next.hooks.UserPromptSubmit[0]).toEqual(foreignGroup);
    expect(next.hooks.UserPromptSubmit[1]!.hooks[0]!.command).toBe(OUR_HOOK);
  });

  it('already-ours statusLine with a different cliPath, state {previousStatusLine: X} → command updated, previous still X', () => {
    const X = { type: 'command', command: 'my-line.sh' };
    const state: InstallState = { version: 1, previousStatusLine: X, backupPath: null, installedAt: 5 };
    const cur = { statusLine: { type: 'command', command: 'node "/old/dist/cli.js" statusline --chain' } };
    const p = planInstall(cur, { ...base, cliPath: '/new/dist/cli.js', mode: 'chain', state });
    expect(p.changed).toBe(true);
    expect((p.next.statusLine as { command: string }).command).toBe('node "/new/dist/cli.js" statusline --chain');
    expect(p.state!.previousStatusLine).toEqual(X);
    expect(p.state!.installedAt).toBe(5);
  });

  it('updates the command of our hook entry in place when cliPath moved', () => {
    const cur = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "/old/dist/cli.js" hook', timeout: 5 }] }] } };
    const p = planInstall(cur, base);
    const ups = (p.next.hooks as typeof cur.hooks).UserPromptSubmit;
    expect(ups).toHaveLength(1);
    expect(ups[0]!.hooks[0]!.command).toBe(OUR_HOOK);
  });

  it('OUR_COMMAND_RE table', () => {
    for (const c of ['agent-budget statusline', 'node "/x/dist/cli.js" statusline --chain', 'node "/x/agent-budget-v1/dist/cli.js" hook']) {
      expect(OUR_COMMAND_RE.test(c), c).toBe(true);
    }
    for (const c of ['ccusage statusline', 'node /other/thing.js hook']) expect(OUR_COMMAND_RE.test(c), c).toBe(false);
  });

  it('statusline:false → no statusLine entry; hook:false → no hooks entry', () => {
    const a = planInstall({}, { ...base, statusline: false });
    expect(a.next).not.toHaveProperty('statusLine');
    expect(a.next).toHaveProperty('hooks');
    const b = planInstall({}, { ...base, hook: false });
    expect(b.next).not.toHaveProperty('hooks');
    expect(b.next).toHaveProperty('statusLine');
    const c = planInstall({ statusLine: clone(FOREIGN) }, { ...base, statusline: false, hook: false });
    expect(c.changed).toBe(false);
  });

  it('hooks key null or missing → hooks added without touching statusLine', () => {
    const sl = { type: 'command', command: `${OUR_STATUS}` };
    for (const cur of [{ statusLine: sl }, { statusLine: sl, hooks: null }]) {
      const p = planInstall(clone(cur), base);
      expect(p.next.statusLine).toEqual(sl);
      expect(p.changed).toBe(true);
      expect(p.next.hooks).toEqual({ UserPromptSubmit: [{ hooks: [{ type: 'command', command: OUR_HOOK, timeout: 5 }] }] });
    }
  });

  it('leaves an unrecognised statusLine shape untouched', () => {
    const p = planInstall({ statusLine: 'weird' }, base);
    expect(p.next.statusLine).toBe('weird');
    expect(p.warnings.some((a) => /unrecognised/.test(a))).toBe(true);
  });

  it('throws on structurally unexpected hooks values instead of overwriting them', () => {
    expect(() => planInstall({ hooks: 'x' }, base)).toThrow(/hooks/);
    expect(() => planInstall({ hooks: { UserPromptSubmit: {} } }, base)).toThrow(/UserPromptSubmit/);
  });

  it('shell-escapes a cliPath with spaces, quotes and $ so the installed command stays one literal path', () => {
    const p = planInstall({}, { ...base, cliPath: '/a b/$HOME/"q"/dist/cli.js' });
    expect((p.next.statusLine as { command: string }).command).toBe('node "/a b/\\$HOME/\\"q\\"/dist/cli.js" statusline');
  });

  it('refuses a cliPath whose command would not be recognised as ours', () => {
    expect(() => planInstall({}, { ...base, cliPath: '/some/other/thing.js' })).toThrow(/recogni/);
  });

  it('actions lists a line per change, and is [] when changed is false', () => {
    const p = planInstall({}, base);
    expect(p.actions).toHaveLength(2);
    expect(p.actions.join('\n')).toMatch(/add statusLine/);
    expect(p.actions.join('\n')).toMatch(/add hook UserPromptSubmit/);
    const again = planInstall(p.next, { ...base, state: p.state });
    expect(again.changed).toBe(false);
    expect(again.actions).toEqual([]);
  });
});

describe('planUninstall', () => {
  it('removes only our entries, restores previousStatusLine, and round-trips to a deep-equal original', () => {
    const originals: Array<Record<string, unknown>> = [
      {},
      { statusLine: clone(FOREIGN), model: 'x' },
      { statusLine: { type: 'command', command: 'a', padding: 0, refreshInterval: 5 }, hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo hi' }] }], Stop: [] } },
      { permissions: { deny: ['x'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint' }] }] } },
    ];
    for (const orig of originals) {
      const mode: Mode = 'statusLine' in orig ? 'chain' : 'compact';
      const inst = planInstall(clone(orig), { ...base, mode });
      expect(inst.changed).toBe(true);
      const un = planUninstall(inst.next, inst.state);
      expect(un.changed).toBe(true);
      expect(un.next).toEqual(orig);
      expect(un.state).toBeNull();
    }
  });

  it('keeps a foreign entry that shares a group with ours', () => {
    const cur = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo hi' }, { type: 'command', command: OUR_HOOK }] }] } };
    const un = planUninstall(cur, null);
    expect(un.next).toEqual({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo hi' }] }] } });
  });

  it('with state null and a statusLine that is ours → statusLine removed, not restored', () => {
    const un = planUninstall({ statusLine: { type: 'command', command: `${OUR_STATUS} --chain` }, keep: 1 }, null);
    expect(un.next).toEqual({ keep: 1 });
    expect(un.actions.join('\n')).toMatch(/remove statusLine/);
  });

  it('leaves a foreign statusLine alone even if state remembers a previous one', () => {
    const state: InstallState = { version: 1, previousStatusLine: { type: 'command', command: 'old' }, backupPath: null, installedAt: 1 };
    const un = planUninstall({ statusLine: clone(FOREIGN) }, state);
    expect(un.changed).toBe(false);
    expect(un.next).toEqual({ statusLine: FOREIGN });
  });

  it('on settings with no trace of us → changed false, actions []', () => {
    const cur = { statusLine: clone(FOREIGN), hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo' }] }] } };
    const un = planUninstall(cur, null);
    expect(un.changed).toBe(false);
    expect(un.actions).toEqual([]);
    expect(un.next).toEqual(cur);
  });
});

describe('paths, state and applyPlan (scratch dir only)', () => {
  const dirs: string[] = [];
  afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });
  function scratch(): { dir: string; env: NodeJS.ProcessEnv; file: string } {
    const dir = mkdtempSync(join(tmpdir(), 'agent-budget-settings-'));
    dirs.push(dir);
    const env: NodeJS.ProcessEnv = { CLAUDE_CONFIG_DIR: join(dir, 'claude'), XDG_CONFIG_HOME: join(dir, 'xdg'), HOME: join(dir, 'home') };
    const file = settingsPath(env);
    // Safety guard: a missing override must never let a test touch the real config.
    for (const p of [file, statePath(env)]) expect(resolve(p).startsWith(resolve(tmpdir()) + sep), p).toBe(true);
    return { dir, env, file };
  }

  it('settingsPath / statePath resolution', () => {
    expect(settingsPath({ CLAUDE_CONFIG_DIR: '/c' })).toBe('/c/settings.json');
    expect(settingsPath({ HOME: '/h' })).toBe('/h/.claude/settings.json');
    expect(statePath({ XDG_CONFIG_HOME: '/xdg' })).toBe('/xdg/agent-budget/install.json');
    expect(statePath({ AGENT_BUDGET_CONFIG: '/cfg/c.json' })).toBe('/cfg/install.json');
  });

  it('readState is null on missing/corrupt/invalid; writeState round-trips atomically and null deletes', () => {
    const { env } = scratch();
    expect(readState(env)).toBeNull();
    mkdirSync(join(statePath(env), '..'), { recursive: true });
    writeFileSync(statePath(env), '{not json');
    expect(readState(env)).toBeNull();
    writeFileSync(statePath(env), JSON.stringify({ version: 1, previousStatusLine: { command: 5 }, backupPath: null, installedAt: 1 }));
    expect(readState(env)).toBeNull();
    const s: InstallState = { version: 1, previousStatusLine: { type: 'command', command: 'x', padding: 1 }, backupPath: '/b', installedAt: 9 };
    writeState(env, s);
    expect(readState(env)).toEqual(s);
    expect(readdirSync(join(statePath(env), '..'))).toEqual(['install.json']);
    writeState(env, null);
    expect(existsSync(statePath(env))).toBe(false);
    expect(() => writeState(env, null)).not.toThrow();
  });

  it('applyPlan on a missing file creates it (and its directory) without a backup', () => {
    const { file } = scratch();
    const plan = planInstall({}, base);
    expect(applyPlan(file, plan, { nowSec: 42 }).backupPath).toBeNull();
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(plan.next);
    expect(readdirSync(join(file, '..'))).toEqual(['settings.json']);
  });

  it('applyPlan backs up byte-identically with a timestamp, keeps file mode and indentation, leaves no temp file', () => {
    const { file } = scratch();
    mkdirSync(join(file, '..'), { recursive: true });
    const orig = '{\n\t"b": 1,\n\t"a": [1,2]\n}';
    writeFileSync(file, orig);
    chmodSync(file, 0o600);
    const { backupPath } = applyPlan(file, planInstall(JSON.parse(orig), base), { nowSec: 42 });
    expect(backupPath).toBe(`${file}.agent-budget-bak-42`);
    expect(readFileSync(backupPath!, 'utf8')).toBe(orig);
    expect(statSync(backupPath!).mode & 0o777).toBe(0o600);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, 'utf8').startsWith('{\n\t"b": 1,')).toBe(true);
    expect(readdirSync(join(file, '..')).sort()).toEqual(['settings.json', 'settings.json.agent-budget-bak-42']);
  });

  it('applyPlan never overwrites an existing backup from the same second', () => {
    const { file } = scratch();
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '{}');
    const a = applyPlan(file, planInstall({}, base), { nowSec: 7 }).backupPath;
    const b = applyPlan(file, planInstall({}, { ...base, mode: 'silent' }), { nowSec: 7 }).backupPath;
    expect(a).not.toBe(b);
    expect(readFileSync(a!, 'utf8')).toBe('{}');
    expect(JSON.parse(readFileSync(b!, 'utf8')).statusLine.command).toBe(OUR_STATUS);
  });

  it('applyPlan writes through a symlinked settings.json instead of replacing the link', () => {
    const { dir, file } = scratch();
    mkdirSync(join(file, '..'), { recursive: true });
    const real = join(dir, 'dotfiles-settings.json');
    writeFileSync(real, '{"keep":true}');
    symlinkSync(real, file);
    applyPlan(file, planInstall({ keep: true }, base), { nowSec: 1 });
    expect(statSync(file).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).keep).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8')).statusLine.command).toBe(OUR_STATUS);
  });

  it('applyPlan aborts without touching the file when the backup cannot be written', () => {
    const { file } = scratch();
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '{"orig":1}');
    chmodSync(file, 0o000); // unreadable: the backup copy fails, the write must never happen
    try {
      expect(() => applyPlan(file, planInstall({ orig: 1 }, base), { nowSec: 5 })).toThrow();
    } finally {
      chmodSync(file, 0o600);
    }
    expect(readFileSync(file, 'utf8')).toBe('{"orig":1}');
    expect(readdirSync(join(file, '..'))).toEqual(['settings.json']);
  });
});
