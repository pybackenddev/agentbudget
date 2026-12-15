import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openLedger } from '../src/core/ledger.js';
import { compactLine, parseStatusline } from '../src/core/statusline.js';
import { OUR_COMMAND_RE, PKG_NAME } from '../src/meta.js';
import { loadFixture, runCli } from './helpers.js';

const NOW = 1_797_280_000;
const FULL = loadFixture('statusline-full.json');

interface Scratch {
  dir: string; claude: string; settings: string; state: string; db: string; env: NodeJS.ProcessEnv;
}
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function scratch(): Scratch {
  const dir = mkdtempSync(join(tmpdir(), 'agentbudget-init-'));
  dirs.push(dir);
  const claude = join(dir, 'claude');
  const s: Scratch = {
    dir, claude, settings: join(claude, 'settings.json'), state: join(dir, 'xdg', 'agent-budget', 'install.json'),
    db: join(dir, 'data', 'ledger.db'),
    env: {
      CLAUDE_CONFIG_DIR: claude, XDG_CONFIG_HOME: join(dir, 'xdg'), XDG_DATA_HOME: join(dir, 'data'),
      AGENT_BUDGET_DB: join(dir, 'data', 'ledger.db'), AGENT_BUDGET_NOW: String(NOW),
    },
  };
  // Safety guard: a missing override must never let a test reach the real home directory.
  for (const p of [s.settings, s.state, s.db]) expect(resolve(p).startsWith(resolve(tmpdir()) + sep), p).toBe(true);
  return s;
}
function put(s: Scratch, content: unknown): string {
  mkdirSync(s.claude, { recursive: true });
  const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n';
  writeFileSync(s.settings, text);
  return text;
}
/** This scratch's entry in install.json (keyed by settings path), or undefined. */
function stateOf(s: Scratch, settings = s.settings): any {
  return existsSync(s.state) ? JSON.parse(readFileSync(s.state, 'utf8')).installs?.[settings] : undefined;
}
const read = (s: Scratch): any => JSON.parse(readFileSync(s.settings, 'utf8'));
const baks = (s: Scratch): string[] => (existsSync(s.claude) ? readdirSync(s.claude).filter((f) => f.includes('.agent-budget-bak-')) : []);
const init = (s: Scratch, ...args: string[]) => runCli(['init', ...args], { env: s.env });
function rows(s: Scratch) {
  const l = openLedger(s.db);
  try { return l.recent({}); } finally { l.close(); }
}

/** Run the statusLine.command exactly as Claude Code would (via a shell), in the scratch env. */
function runInstalled(s: Scratch, stdin: string): Promise<{ stdout: string; code: number; ms: number }> {
  const command: string = read(s).statusLine.command;
  return new Promise((res, rej) => {
    const t0 = performance.now();
    const child = spawn('sh', ['-c', command], { env: { PATH: process.env.PATH, HOME: s.dir, ...s.env } });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.on('error', rej);
    child.on('close', (code) => res({ stdout, code: code ?? -1, ms: performance.now() - t0 }));
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

describe('init / uninstall e2e', () => {
  it('init on a missing settings.json creates it and the db-less install works', async () => {
    const s = scratch();
    const r = await init(s);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    const j = read(s);
    expect(j.statusLine.command).toMatch(OUR_COMMAND_RE);
    expect(j.hooks.UserPromptSubmit[0].hooks[0]).toMatchObject({ type: 'command', timeout: 5 });
    expect(j.hooks.UserPromptSubmit[0].hooks[0].command).toMatch(OUR_COMMAND_RE);
    expect(existsSync(s.db)).toBe(false);
    const run = await runInstalled(s, FULL);
    expect(run.code).toBe(0);
    expect(run.stdout).toBe(compactLine(parseStatusline(FULL)!) + '\n');
  });

  it('init --dry-run prints each action, writes no settings file, no backup and no install.json', async () => {
    const s = scratch();
    const r = await init(s, '--dry-run');
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/add statusLine/);
    expect(r.stdout).toMatch(/add hook UserPromptSubmit/);
    expect(existsSync(s.claude)).toBe(false);
    expect(existsSync(s.state)).toBe(false);
    const before = put(s, { statusLine: { type: 'command', command: 'mine' } });
    const r2 = await init(s, '--dry-run');
    expect(r2.code).toBe(0);
    expect(readFileSync(s.settings, 'utf8')).toBe(before);
    expect(baks(s)).toEqual([]);
    expect(existsSync(s.state)).toBe(false);
  });

  it('init twice: second run prints "already installed", exit 0, backups unchanged; install.json keeps the ORIGINAL previousStatusLine', async () => {
    const s = scratch();
    const prev = { type: 'command', command: "printf 'USER'", padding: 1 };
    put(s, { statusLine: prev, keep: 1 });
    expect((await init(s)).code).toBe(0);
    const afterFirst = readFileSync(s.settings, 'utf8');
    const nBak = baks(s).length;
    expect(nBak).toBe(1);
    const second = await init(s);
    expect(second.code).toBe(0);
    expect(second.stdout).toMatch(/already installed/);
    expect(baks(s).length).toBe(nBak);
    expect(readFileSync(s.settings, 'utf8')).toBe(afterFirst);
    expect(stateOf(s).previousStatusLine).toEqual(prev);
    expect(read(s).statusLine.command).toMatch(/statusline --chain$/);
  });

  it('init writes install.json (next to the config file) after settings are written; with --dry-run it does not', async () => {
    const s = scratch();
    await init(s, '--dry-run');
    expect(existsSync(s.state)).toBe(false);
    await init(s);
    const st = stateOf(s);
    expect(st).toMatchObject({ version: 1, previousStatusLine: null, backupPath: null, installedAt: NOW });
  });

  it('a foreign `dist/cli.js` statusLine without a statusline arg is chained (saved + wrapped), never silently replaced', async () => {
    const s = scratch();
    const prev = { type: 'command', command: 'node ~/ccstatus/dist/cli.js' };
    put(s, { statusLine: prev });
    expect((await init(s)).code).toBe(0);
    expect(read(s).statusLine.command).toMatch(/statusline --chain$/);
    expect(stateOf(s).previousStatusLine).toEqual(prev);
    expect((await runCli(['uninstall'], { env: s.env })).code).toBe(0);
    expect(read(s).statusLine).toEqual(prev);
  });

  it('a foreign `dist/cli.js hook` and statusline are never rewritten or removed by init/uninstall', async () => {
    const s = scratch();
    const orig = {
      statusLine: { type: 'command', command: 'node /x/othertool/dist/cli.js statusline' },
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'node /x/othertool/dist/cli.js hook', timeout: 7 }] }] },
    };
    put(s, orig);
    expect((await init(s)).code).toBe(0);
    const j = read(s);
    expect(j.hooks.UserPromptSubmit[0]).toEqual(orig.hooks.UserPromptSubmit[0]);
    expect(j.hooks.UserPromptSubmit).toHaveLength(2);
    expect(stateOf(s).previousStatusLine).toEqual(orig.statusLine);
    expect((await runCli(['uninstall'], { env: s.env })).code).toBe(0);
    expect(read(s)).toEqual(orig);
    // uninstall on foreign entries with no install at all changes nothing
    const s2 = scratch();
    const txt = put(s2, orig);
    const r = await runCli(['uninstall'], { env: s2.env });
    expect(r.code).toBe(0);
    expect(readFileSync(s2.settings, 'utf8')).toBe(txt);
  });

  it('two Claude config dirs (A then B) keep separate state: init, chain and uninstall never cross over', async () => {
    const a = scratch();
    const b: Scratch = { ...a, claude: join(a.dir, 'claudeB'), settings: join(a.dir, 'claudeB', 'settings.json'), env: { ...a.env, CLAUDE_CONFIG_DIR: join(a.dir, 'claudeB') } };
    const prevA = { type: 'command', command: "printf 'LINE-A'" };
    const prevB = { type: 'command', command: "printf 'LINE-B'" };
    put(a, { statusLine: prevA });
    put(b, { statusLine: prevB });
    expect((await init(a)).code).toBe(0);
    expect((await init(b)).code).toBe(0);
    expect(stateOf(a).previousStatusLine).toEqual(prevA);
    expect(stateOf(a, b.settings).previousStatusLine).toEqual(prevB);
    expect((await runInstalled(a, FULL)).stdout).toBe('LINE-A');
    expect((await runInstalled(b, FULL)).stdout).toBe('LINE-B');
    // uninstall B restores B's line and leaves A's install intact
    expect((await runCli(['uninstall'], { env: b.env })).code).toBe(0);
    expect(read(b).statusLine).toEqual(prevB);
    expect(stateOf(a)).toBeDefined();
    expect((await runInstalled(a, FULL)).stdout).toBe('LINE-A');
    expect((await runCli(['uninstall'], { env: a.env })).code).toBe(0);
    expect(read(a).statusLine).toEqual(prevA);
    expect(existsSync(a.state)).toBe(false);
  });

  it('a dir with no entry of its own never chains another dir\'s command (falls back to compactLine)', async () => {
    const a = scratch();
    const b: Scratch = { ...a, claude: join(a.dir, 'claudeB'), settings: join(a.dir, 'claudeB', 'settings.json'), env: { ...a.env, CLAUDE_CONFIG_DIR: join(a.dir, 'claudeB') } };
    put(a, { statusLine: { type: 'command', command: "printf 'LINE-A'" } });
    await init(a);
    // B points at our --chain command (copied) but was never installed itself
    put(b, { statusLine: { type: 'command', command: read(a).statusLine.command } });
    const r = await runInstalled(b, FULL);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(compactLine(parseStatusline(FULL)!) + '\n');
  });

  it('init refuses (exit 1, nothing written) when settings.json changes between read and write', async () => {
    // Drive main() in-process with an Io whose stdout hook edits the file after planning has been read.
    const { main } = await import('../src/cli.js');
    const { fakeIo } = await import('./helpers.js');
    const s = scratch();
    put(s, { keep: 1 });
    const io = fakeIo('', s.env);
    let tampered = false;
    const orig = io.stdout;
    io.stdout = (t: string) => { // report() prints the plan before applyPlan runs
      orig(t);
      if (!tampered) { tampered = true; writeFileSync(s.settings, '{"keep":1,"edited":"meanwhile"}'); }
    };
    const argv1 = process.argv[1];
    process.argv[1] = join(resolve(import.meta.dirname, '..'), 'dist', 'cli.js'); // init derives cliPath from argv[1]
    try {
      expect(await main(['init'], io)).toBe(1);
    } finally {
      process.argv[1] = argv1!;
    }
    expect(io.err).toMatch(/changed since it was read/);
    expect(readFileSync(s.settings, 'utf8')).toBe('{"keep":1,"edited":"meanwhile"}');
    expect(baks(s)).toEqual([]);
    expect(existsSync(s.state)).toBe(false);
  });

  it('a cliPath containing /_npx/ without --yes: exit 1, nothing written; with --yes proceeds', async () => {
    const s = scratch();
    const root = resolve(import.meta.dirname, '..');
    const fake = join(s.dir, '_npx', 'abc123', 'node_modules', PKG_NAME);
    mkdirSync(fake, { recursive: true });
    cpSync(join(root, 'dist'), join(fake, 'dist'), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(fake, 'node_modules'));
    expect(fake).toContain('/_npx/');
    const run = (...a: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((res, rej) => {
      const c = spawn(process.execPath, [join(fake, 'dist', 'cli.js'), 'init', ...a], { env: { PATH: process.env.PATH, ...s.env } });
      let stdout = ''; let stderr = '';
      c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d));
      c.on('error', rej); c.on('close', (code) => res({ code: code ?? -1, stdout, stderr }));
    });
    const no = await run();
    expect(no.code).toBe(1);
    expect(no.stderr).toMatch(/npm i -g/);
    expect(existsSync(s.claude)).toBe(false);
    expect(existsSync(s.state)).toBe(false);
    const yes = await run('--yes');
    expect(yes.code).toBe(0);
    expect(read(s).statusLine.command).toContain('/_npx/');
    expect(read(s).statusLine.command).toMatch(OUR_COMMAND_RE); // the scoped _npx layout is recognised as ours
    expect((await runCli(['uninstall'], { env: s.env })).code).toBe(0);
    expect(existsSync(s.state)).toBe(false);
  });

  it('a global install under the scoped package dir (<prefix>/lib/node_modules/@scope/pkg): init, re-init, chain and uninstall round-trip', async () => {
    const root = resolve(import.meta.dirname, '..');
    const orig = { statusLine: { type: 'command', command: "printf 'USER'", padding: 0 }, permissions: { allow: ['a'] } };
    const s = scratch();
    put(s, orig);
    const pkg = join(s.dir, 'prefix', 'lib', 'node_modules', PKG_NAME);
    mkdirSync(pkg, { recursive: true });
    cpSync(join(root, 'dist'), join(pkg, 'dist'), { recursive: true });
    symlinkSync(join(root, 'node_modules'), join(pkg, 'node_modules'));
    expect(pkg).toContain(`/node_modules/${PKG_NAME}`);
    const run = (...a: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((res, rej) => {
      const c = spawn(process.execPath, [join(pkg, 'dist', 'cli.js'), ...a], { env: { PATH: process.env.PATH, HOME: s.dir, ...s.env } });
      let stdout = ''; let stderr = '';
      c.stdout.on('data', (d) => (stdout += d)); c.stderr.on('data', (d) => (stderr += d));
      c.on('error', rej); c.on('close', (code) => res({ code: code ?? -1, stdout, stderr }));
    });
    expect((await run('init', '--dry-run')).code).toBe(0);
    expect(read(s)).toEqual(orig); // dry run changed nothing
    expect((await run('init')).code).toBe(0);
    const j = read(s);
    expect(j.statusLine.command).toContain(`/node_modules/${PKG_NAME}/dist/cli.js`);
    expect(j.statusLine.command).toMatch(OUR_COMMAND_RE);
    expect(j.hooks.UserPromptSubmit[0].hooks[0].command).toMatch(OUR_COMMAND_RE);
    expect(stateOf(s).previousStatusLine.command).toBe("printf 'USER'"); // the user's statusline was saved, not lost
    const again = await run('init'); // recognised as already installed, not "foreign" and not duplicated
    expect(again.code).toBe(0);
    expect(read(s).hooks.UserPromptSubmit).toHaveLength(1);
    expect((await run('uninstall')).code).toBe(0);
    expect(read(s)).toEqual(orig);
    expect(existsSync(s.state)).toBe(false);
  });

  it('init backs up an existing settings.json byte-identically (file bytes compared) before modifying it', async () => {
    const s = scratch();
    const orig = put(s, '{\n    "model":   "x",\n  "env": {"A":"1"}\n}\n');
    await init(s);
    const [bak] = baks(s);
    expect(bak).toBeDefined();
    expect(readFileSync(join(s.claude, bak!)).equals(Buffer.from(orig))).toBe(true);
    expect(bak).toBe(`settings.json.agent-budget-bak-${NOW}`);
    expect(readFileSync(s.settings, 'utf8')).not.toBe(orig);
    expect(stateOf(s).backupPath).toBe(join(s.claude, bak!));
  });

  it('uninstall is dispatched: "agentbudget uninstall" exits 0 (not module-not-found)', async () => {
    const s = scratch();
    const r = await runCli(['uninstall'], { env: s.env });
    expect(r.code).toBe(0);
    expect(r.stderr).toBe('');
    expect(existsSync(s.claude)).toBe(false);
  });

  it('invalid JSON settings.json: init exits 1 with a message naming the file, the file is byte-identical, no backup', async () => {
    const s = scratch();
    const orig = put(s, '{ "statusLine": ');
    const r = await init(s);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(s.settings);
    expect(r.stderr).toMatch(/not valid JSON/);
    expect(readFileSync(s.settings, 'utf8')).toBe(orig);
    expect(baks(s)).toEqual([]);
    expect(existsSync(s.state)).toBe(false);
    const u = await runCli(['uninstall'], { env: s.env });
    expect(u.code).toBe(1);
    expect(readFileSync(s.settings, 'utf8')).toBe(orig);
  });

  it('settings.json that is valid JSON but not an object ([] or "x" or null) is treated like invalid', async () => {
    for (const body of ['[]', '"x"', 'null', '42']) {
      const s = scratch();
      put(s, body);
      const r = await init(s);
      expect(r.code, body).toBe(1);
      expect(r.stderr).toContain(s.settings);
      expect(readFileSync(s.settings, 'utf8')).toBe(body);
      expect(baks(s)).toEqual([]);
    }
  });

  it('an empty settings.json is refused too (never silently replaced)', async () => {
    const s = scratch();
    put(s, '');
    expect((await init(s)).code).toBe(1);
    expect(readFileSync(s.settings, 'utf8')).toBe('');
  });

  it('statusLine present but hooks key missing/null → hooks added without touching statusLine', async () => {
    for (const hooks of [undefined, null]) {
      const s = scratch();
      const ours = { type: 'command', command: 'node "/x/agent-budget/dist/cli.js" statusline' };
      put(s, { statusLine: ours, ...(hooks === null ? { hooks } : {}) });
      expect((await init(s, '--no-statusline')).code).toBe(0);
      const j = read(s);
      expect(j.statusLine).toEqual(ours);
      expect(j.hooks.UserPromptSubmit[0].hooks[0].command).toMatch(OUR_COMMAND_RE);
    }
  });

  it('uninstall after init restores the original settings.json (deep-equal); uninstall --dry-run changes nothing', async () => {
    const originals: unknown[] = [
      {},
      { statusLine: { type: 'command', command: "printf 'USER'", padding: 0 }, permissions: { allow: ['a'] }, hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo hi' }] }], Stop: [] } },
    ];
    for (const orig of originals) {
      const s = scratch();
      put(s, orig);
      expect((await init(s)).code).toBe(0);
      const installed = readFileSync(s.settings, 'utf8');
      expect(installed).not.toBe(JSON.stringify(orig));
      const dry = await runCli(['uninstall', '--dry-run'], { env: s.env });
      expect(dry.code).toBe(0);
      expect(dry.stdout).toMatch(/remove/);
      expect(readFileSync(s.settings, 'utf8')).toBe(installed);
      expect(existsSync(s.state)).toBe(true);
      const un = await runCli(['uninstall'], { env: s.env });
      expect(un.code).toBe(0);
      expect(read(s)).toEqual(orig);
      expect(existsSync(s.state)).toBe(false);
    }
  });

  it('init --no-hook writes no hooks entry; --no-statusline writes no statusLine entry', async () => {
    const a = scratch();
    await init(a, '--no-hook');
    expect(read(a)).not.toHaveProperty('hooks');
    expect(read(a).statusLine.command).toMatch(OUR_COMMAND_RE);
    const b = scratch();
    await init(b, '--no-statusline');
    expect(read(b)).not.toHaveProperty('statusLine');
    expect(read(b).hooks).toBeDefined();
  });

  it('--silent installs the silent collector: prints nothing, still ingests; conflicting flags exit 2', async () => {
    const s = scratch();
    expect((await init(s, '--silent')).code).toBe(0);
    expect(read(s).statusLine.command).toMatch(/statusline --silent$/);
    const run = await runInstalled(s, FULL);
    expect(run.stdout).toBe('');
    expect(rows(s).some((r) => r.kind === 'plan-window')).toBe(true);
    const bad = await init(scratch(), '--silent', '--chain');
    expect(bad.code).toBe(2);
    expect((await init(scratch(), '--bogus')).code).toBe(2);
  });

  it('failures are reported on stderr with a non-zero exit and a log entry (not swallowed)', async () => {
    const s = scratch();
    mkdirSync(s.claude, { recursive: true });
    mkdirSync(s.settings); // settings.json is a directory: reading it fails with EISDIR
    const r = await init(s);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(s.settings);
    const log = readFileSync(join(dirname(s.db), 'errors.log'), 'utf8');
    expect(log).toMatch(/\[init\]/);
  });
});

describe('statusline --chain e2e', () => {
  async function chained(userCmd: string): Promise<Scratch> {
    const s = scratch();
    put(s, { statusLine: { type: 'command', command: userCmd } });
    expect((await init(s)).code).toBe(0);
    expect(read(s).statusLine.command).toMatch(/statusline --chain$/);
    return s;
  }
  const fallback = compactLine(parseStatusline(FULL)!) + '\n';

  it("with a user statusline `printf 'USER-LINE'`, statusline --chain prints USER-LINE and the ledger has the plan-window row", async () => {
    const s = await chained("printf 'USER-LINE'");
    const r = await runInstalled(s, FULL);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('USER-LINE');
    expect(rows(s).filter((x) => x.kind === 'plan-window')).toHaveLength(1);
  });

  it('the user command receives the raw stdin', async () => {
    const s = await chained('cat');
    expect((await runInstalled(s, FULL)).stdout).toBe(FULL);
  });

  it('user command exits 1 → still exits 0, ledger row written, stdout equals compactLine (fallback)', async () => {
    const s = await chained('echo broken; exit 1');
    const r = await runInstalled(s, FULL);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(fallback);
    expect(rows(s).filter((x) => x.kind === 'plan-window')).toHaveLength(1);
  });

  it('user command prints nothing → falls back to compactLine', async () => {
    const s = await chained('true');
    expect((await runInstalled(s, FULL)).stdout).toBe(fallback);
  });

  it('user command hangs (sleep 30) → returns in < 3500 ms with exit 0 and row written', async () => {
    const s = await chained('sleep 30');
    const r = await runInstalled(s, FULL);
    expect(r.ms).toBeLessThan(3500);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(fallback);
    expect(rows(s).filter((x) => x.kind === 'plan-window')).toHaveLength(1);
  });

  it("empty or garbage stdin: the raw stdin is still passed to the user's command, nothing written to the ledger, exit 0", async () => {
    const s = await chained('cat');
    for (const raw of ['', 'garbage{']) {
      const r = await runInstalled(s, raw);
      expect(r.code).toBe(0);
      expect(r.stdout).toBe(raw);
    }
    expect(existsSync(s.db) ? rows(s) : []).toEqual([]);
  });

  it('statusline --chain with a missing/corrupt install.json → exit 0, prints compactLine', async () => {
    const s = await chained("printf 'USER-LINE'");
    writeFileSync(s.state, '{corrupt');
    let r = await runInstalled(s, FULL);
    expect([r.code, r.stdout]).toEqual([0, fallback]);
    rmSync(s.state);
    r = await runInstalled(s, FULL);
    expect([r.code, r.stdout]).toEqual([0, fallback]);
  });

  it('a hand-edited install.json pointing at our own command is never executed (no recursion)', async () => {
    const s = await chained("printf 'USER-LINE'");
    const st = JSON.parse(readFileSync(s.state, 'utf8'));
    st.installs[s.settings].previousStatusLine.command = read(s).statusLine.command;
    writeFileSync(s.state, JSON.stringify(st));
    const r = await runInstalled(s, FULL);
    expect([r.code, r.stdout]).toEqual([0, fallback]);
    expect(r.ms).toBeLessThan(3500);
  });
});
