import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OUR_COMMAND_RE, PKG_NAME, ourCommandRe } from '../src/meta.js';
import {
  applyPlan, planInstall, planUninstall, readState, settingsPath, statePath, writeState,
  type InstallState, type Mode,
} from '../src/core/settings.js';

const CLI = '/x/agent-budget/dist/cli.js';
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
    const cur = { statusLine: { type: 'command', command: 'node "/old/agent-budget/dist/cli.js" statusline --chain' } };
    const p = planInstall(cur, { ...base, cliPath: '/new/agent-budget/dist/cli.js', mode: 'chain', state });
    expect(p.changed).toBe(true);
    expect((p.next.statusLine as { command: string }).command).toBe('node "/new/agent-budget/dist/cli.js" statusline --chain');
    expect(p.state!.previousStatusLine).toEqual(X);
    expect(p.state!.installedAt).toBe(5);
  });

  it('updates the command of our hook entry in place when cliPath moved', () => {
    const cur = { hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node "/old/agent-budget/dist/cli.js" hook', timeout: 5 }] }] } };
    const p = planInstall(cur, base);
    const ups = (p.next.hooks as typeof cur.hooks).UserPromptSubmit;
    expect(ups).toHaveLength(1);
    expect(ups[0]!.hooks[0]!.command).toBe(OUR_HOOK);
  });

  it('OUR_COMMAND_RE and the scoped package (PKG_NAME): real install layouts are ours, other scopes and look-alikes are not', () => {
    const ours = [
      `node "/usr/lib/node_modules/${PKG_NAME}/dist/cli.js" statusline --chain`,
      `node "/h/.npm/_npx/0a1b2c3d/node_modules/${PKG_NAME}/dist/cli.js" hook`,
      `node "/opt/homebrew/lib/node_modules/${PKG_NAME}/dist/cli.js" statusline --silent`,
      `node "/a b/\\$HOME/\\"q\\"/node_modules/${PKG_NAME}/dist/cli.js" hook`,
      `npx -y ${PKG_NAME} hook`, `npx ${PKG_NAME} statusline --chain`, `${PKG_NAME} hook`,
      'node "/home/u/agent-budget/dist/cli.js" hook', 'node "/home/u/agentbudget/dist/cli.js" statusline', // dev checkouts
      'node "/usr/lib/node_modules/agent-budget/dist/cli.js" hook', // legacy global install
    ];
    for (const c of ours) expect(OUR_COMMAND_RE.test(c), c).toBe(true);
    const foreign = [
      'node "/x/@someoneelse/agentbudget/dist/cli.js" hook',
      'node "/x/@someoneelse/agent-budget/dist/cli.js" statusline',
      'node "/home/u/agent-budget-notes/othertool/dist/cli.js" hook',
      'node "/x/@pybackenddev/othertool/dist/cli.js" hook',
      'node "/x/@pybackenddev/agentbudget/sub/dist/cli.js" hook',
      'node "/x/@pybackenddev/agentbudget/dist/cli.js" hook; rm -rf ~',
      'npx -y @someoneelse/agentbudget hook',
      '/x/@someoneelse/agentbudget hook',
      '@someoneelse/agentbudget hook',
      'ccusage statusline; @pybackenddev/agentbudget statusline',
      'echo @pybackenddev/agentbudget hook',
      'node "/x/@pybackenddev/agentbudget/dist/cli.js" snapshot',
      'node "/x/@pybackenddev-evil/agentbudget/dist/cli.js" hook',
      'node "/x/@pybackenddev/agent-budget/dist/cli.js" hook', // never a published package
    ];
    for (const c of foreign) expect(OUR_COMMAND_RE.test(c), c).toBe(false);
  });

  it('ourCommandRe escapes `@` and `/` (and other regex metacharacters) in names, so they only match literally', () => {
    const re = ourCommandRe(['@sc.pe/pkg+x']);
    expect(re.test('node "/n/@sc.pe/pkg+x/dist/cli.js" hook')).toBe(true);
    expect(re.test('node "/n/@scXpe/pkg+x/dist/cli.js" hook')).toBe(false); // `.` is literal
    expect(re.test('node "/n/@sc.pe/pkgx/dist/cli.js" hook')).toBe(false); // `+` is literal
    expect(re.test('node "/n/sc.pe/pkg+x/dist/cli.js" hook')).toBe(false); // the `@` is required
    expect(re.source).toContain('@sc\\.pe\\/pkg\\+x');
  });

  it('OUR_COMMAND_RE table (precise, anchored): ours match, foreign and composite commands do not', () => {
    const ours = [
      'agent-budget statusline', 'agent-budget statusline --silent', 'agent-budget hook',
      'node "/x/agent-budget/dist/cli.js" statusline --chain',
      'node "/x/agent-budget-v1/dist/cli.js" hook',
      'node "/usr/lib/node_modules/agent-budget/dist/cli.js" statusline --silent',
      'node "/h/.npm/_npx/ab12/node_modules/agent-budget/dist/cli.js" hook',
      'node "/a b/\\$HOME/\\"q\\"/agent-budget/dist/cli.js" statusline',
      'node "/home/u/agent-budget-notes/agent-budget/dist/cli.js" hook',
      'node "/Users/me/My Tools/agent-budget-v1/dist/cli.js" statusline --silent',
    ];
    // current name: every legacy-named fixture above has an `agentbudget` twin; legacy installs stay ours
    const renamed = ours.map((c) => c.replaceAll('agent-budget', 'agentbudget'));
    for (const c of [...ours, ...renamed, 'node "/usr/lib/node_modules/agentbudget/dist/cli.js" hook', 'npx -y agentbudget hook']) {
      expect(OUR_COMMAND_RE.test(c), c).toBe(true);
    }
    const foreign = [
      'ccusage statusline', 'node /other/thing.js hook',
      'node /other/dist/cli.js hook', 'node /other/dist/cli.js statusline',
      'node "/x/othertool/dist/cli.js" hook', 'node ~/tools/othertool/dist/cli.js statusline',
      'node "/x/othertool/dist/cli.js"',
      'ccusage statusline; agent-budget statusline --silent',
      'agent-budget statusline --silent | tee /tmp/x',
      'node "/x/agent-budget/dist/cli.js" statusline; rm -rf ~',
      'node "/x/agent-budget/dist/cli.js" statusline --evil',
      'echo node "/x/agent-budget/dist/cli.js" hook',
      'node "/x/agent-budget/dist/cli.js" snapshot --agent claude-code',
      'node "/x/agent-budget-extras/lib/cli.js" hook',
      // the directory that DIRECTLY contains dist must be the package dir
      'node "/home/u/agent-budget-notes/othertool/dist/cli.js" statusline',
      'node "/home/u/agent-budget/node_modules/othertool/dist/cli.js" hook',
      'node "/x/agent-budget/sub/dist/cli.js" statusline --chain',
    ];
    for (const c of [...foreign, ...foreign.map((c) => c.replaceAll('agent-budget', 'agentbudget'))]) {
      expect(OUR_COMMAND_RE.test(c), c).toBe(false);
    }
  });

  it('a foreign `dist/cli.js hook` is preserved verbatim; ours is appended alongside, never rewritten', () => {
    for (const fc of ['node /other/dist/cli.js hook', 'node "/x/othertool/dist/cli.js" hook', 'ccusage hook; agent-budget hook']) {
      const foreign = { hooks: [{ type: 'command', command: fc, timeout: 9 }] };
      const p = planInstall({ hooks: { UserPromptSubmit: [clone(foreign)] } }, base);
      const ups = (p.next.hooks as { UserPromptSubmit: unknown[] }).UserPromptSubmit;
      expect(ups, fc).toHaveLength(2);
      expect(ups[0]).toEqual(foreign);
      expect((ups[1] as typeof foreign).hooks[0]!.command).toBe(OUR_HOOK);
      const un = planUninstall(p.next, p.state);
      expect(un.next, fc).toEqual({ hooks: { UserPromptSubmit: [foreign] } });
    }
  });

  it('a foreign `dist/cli.js statusline` (or composite) statusLine is saved as previousStatusLine and chained, not replaced', () => {
    for (const fc of ['node /x/othertool/dist/cli.js statusline', 'node ~/ccstatus/dist/cli.js', 'ccusage statusline; agent-budget statusline --silent']) {
      const foreign = { type: 'command', command: fc };
      const p = planInstall({ statusLine: clone(foreign) }, { ...base, mode: 'chain' });
      expect(p.state!.previousStatusLine, fc).toEqual(foreign);
      expect((p.next.statusLine as { command: string }).command).toBe(`${OUR_STATUS} --chain`);
      const un = planUninstall(p.next, p.state);
      expect(un.next, fc).toEqual({ statusLine: foreign });
      // and uninstall without our install leaves it alone
      expect(planUninstall({ statusLine: clone(foreign) }, null).changed, fc).toBe(false);
    }
  });

  it('commands recorded in install.json (state.commands) are recognised as ours even if they no longer match the pattern', () => {
    const odd = 'node "/opt/custom/cli.js" statusline --chain';
    const state: InstallState = { version: 1, previousStatusLine: null, backupPath: null, installedAt: 1, commands: [odd] };
    expect(planUninstall({ statusLine: { type: 'command', command: odd } }, state).next).toEqual({});
    expect(planUninstall({ statusLine: { type: 'command', command: odd } }, null).changed).toBe(false);
    const p = planInstall({}, base);
    expect(p.state!.commands).toEqual([OUR_STATUS, OUR_HOOK]);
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
    const p = planInstall({}, { ...base, cliPath: '/a b/$HOME/"q"/agent-budget/dist/cli.js' });
    expect((p.next.statusLine as { command: string }).command).toBe('node "/a b/\\$HOME/\\"q\\"/agent-budget/dist/cli.js" statusline');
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
    const dir = mkdtempSync(join(tmpdir(), 'agentbudget-settings-'));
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

  it('state is keyed per settings path: another config dir never reads, replaces or deletes this one\'s entry', () => {
    const { dir, env } = scratch();
    const envB: NodeJS.ProcessEnv = { ...env, CLAUDE_CONFIG_DIR: join(dir, 'claudeB') };
    expect(statePath(envB)).toBe(statePath(env));
    const a: InstallState = { version: 1, previousStatusLine: { type: 'command', command: 'A-line' }, backupPath: null, installedAt: 1 };
    const b: InstallState = { version: 1, previousStatusLine: { type: 'command', command: 'B-line' }, backupPath: null, installedAt: 2 };
    writeState(env, a);
    expect(readState(envB)).toBeNull();
    writeState(envB, b);
    expect(readState(env)).toEqual(a);
    expect(readState(envB)).toEqual(b);
    writeState(envB, null);
    expect(readState(env)).toEqual(a);
    expect(readState(envB)).toBeNull();
    writeState(env, null);
    expect(existsSync(statePath(env))).toBe(false);
  });

  it('readState is null on missing/corrupt/invalid; writeState round-trips atomically and null deletes', () => {
    const { env } = scratch();
    expect(readState(env)).toBeNull();
    mkdirSync(join(statePath(env), '..'), { recursive: true });
    writeFileSync(statePath(env), '{not json');
    expect(readState(env)).toBeNull();
    writeFileSync(statePath(env), JSON.stringify({ version: 1, installs: { [settingsPath(env)]: { version: 1, previousStatusLine: { command: 5 }, backupPath: null, installedAt: 1 } } }));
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

  it('applyPlan aborts without touching the file when the backup itself cannot be written', () => {
    const { file } = scratch();
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '{"orig":1}');
    // A directory squats on every backup name applyPlan will try: open('wx') fails with EISDIR/EEXIST-like
    // errors that are not retryable (works as root too, unlike chmod tricks).
    const squat = `${file}.agent-budget-bak-5`;
    mkdirSync(squat);
    for (let i = 1; i < 1001; i++) mkdirSync(`${squat}-${i}`);
    expect(() => applyPlan(file, planInstall({ orig: 1 }, base), { nowSec: 5 })).toThrow();
    expect(readFileSync(file, 'utf8')).toBe('{"orig":1}');
    expect(readdirSync(join(file, '..')).filter((f) => !f.includes('.agent-budget-bak-5'))).toEqual(['settings.json']);
  });

  it('applyPlan refuses (no backup, nothing written) when the file changed between planning and applying', () => {
    const { file } = scratch();
    mkdirSync(join(file, '..'), { recursive: true });
    const planned = '{"a":1}';
    writeFileSync(file, planned);
    const plan = planInstall(JSON.parse(planned), base);
    const edited = '{"a":1,"userAdded":true}'; // e.g. the user or Claude Code saved in between
    writeFileSync(file, edited);
    expect(() => applyPlan(file, plan, { nowSec: 9, expected: Buffer.from(planned) })).toThrow(/changed since it was read/);
    expect(readFileSync(file, 'utf8')).toBe(edited);
    expect(readdirSync(join(file, '..'))).toEqual(['settings.json']);
  });

  it('applyPlan refuses when the file appears (or disappears) after it was planned as missing (or present)', () => {
    const { file } = scratch();
    const plan = planInstall({}, base);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, '{"late":1}');
    expect(() => applyPlan(file, plan, { nowSec: 9, expected: null })).toThrow(/changed since it was read/);
    expect(readFileSync(file, 'utf8')).toBe('{"late":1}');
    rmSync(file);
    expect(() => applyPlan(file, plan, { nowSec: 9, expected: Buffer.from('{}') })).toThrow(/changed since it was read/);
    expect(existsSync(file)).toBe(false);
  });
});
