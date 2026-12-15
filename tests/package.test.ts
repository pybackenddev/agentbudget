import { beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { parse } from 'yaml';
import { planInstall, type Mode } from '../src/core/settings.js';
import { BIN_NAME, NODE_FLOOR, OUR_COMMAND_RE, PKG_NAME, PKG_VERSION, ourCommandRe } from '../src/meta.js';

const ROOT = resolve(import.meta.dirname, '..');
const REPO_URL = 'https://github.com/pybackenddev/agentbudget';
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');
const PKG = JSON.parse(read('package.json')) as {
  name: string; version: string; bin: Record<string, string>; exports: Record<string, { import: string }>;
  engines: { node: string }; files: string[]; scripts: Record<string, string>;
  dependencies: Record<string, string>; peerDependencies: Record<string, string>;
  peerDependenciesMeta: Record<string, { optional?: boolean }>; devDependencies: Record<string, string>;
};

/** Newest mtime (ms) of any file under `dir`. */
function newest(dir: string): number {
  let m = 0;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    m = Math.max(m, e.isDirectory() ? newest(p) : statSync(p).mtimeMs);
  }
  return m;
}

/** The built bundle must exist and be newer than src/: the vitest global setup builds it, a bare `tsc`/IDE run does not. */
function requireFreshBuild(): void {
  const cli = join(ROOT, 'dist', 'cli.js');
  if (!existsSync(cli)) throw new Error('dist/cli.js is missing: run `npm run build` (the vitest global setup does this)');
  if (statSync(cli).mtimeMs + 1000 < newest(join(ROOT, 'src'))) {
    throw new Error('dist/ is older than src/: run `npm run build` before this test');
  }
}

function packedFiles(): string[] {
  requireFreshBuild();
  const r = spawnSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts', '--offline'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, npm_config_update_notifier: 'false' },
  });
  if (r.status !== 0) throw new Error(`npm pack --dry-run failed (${r.status}): ${r.stderr}`);
  return (JSON.parse(r.stdout) as Array<{ files: Array<{ path: string }> }>)[0]!.files.map((f) => f.path);
}

describe('tarball contents (npm pack --dry-run)', () => {
  let files: string[] = [];
  beforeAll(() => { files = packedFiles(); });

  it('is exactly an allowlist: package.json, README.md, LICENSE and dist/*.js', () => {
    const bad = files.filter((f) => !(['package.json', 'README.md', 'LICENSE'].includes(f) || /^dist\/[^/]+\.js$/.test(f)));
    expect(bad).toEqual([]);
  });

  it('includes the CLI, the OpenCode plugin entry, README and LICENSE', () => {
    for (const f of ['dist/cli.js', 'dist/plugin.js', 'README.md', 'LICENSE', 'package.json']) expect(files, f).toContain(f);
  });

  it('ships nothing from tests/, docs/, scripts/, src/ or .github/', () => {
    for (const dir of ['tests/', 'docs/', 'scripts/', 'src/', '.github/', '.superpowers/']) {
      expect(files.filter((f) => f.startsWith(dir)), dir).toEqual([]);
    }
  });

  it('every bin and exports target is in the tarball', () => {
    for (const t of [...Object.values(PKG.bin), ...Object.values(PKG.exports).map((e) => e.import)]) {
      expect(files, t).toContain(t.replace(/^\.\//, ''));
    }
    expect(PKG.exports['./opencode']!.import).toBe('./dist/plugin.js');
  });
});

describe('package.json', () => {
  it('has the final name, version and MIT license, tied to src/meta.ts (a half-done rename or bump fails here)', () => {
    expect(PKG.name).toBe(PKG_NAME);
    expect(PKG.version).toBe(PKG_VERSION);
    expect(PKG.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(read('CHANGELOG.md')).toMatch(new RegExp(`^## ${PKG_VERSION.replaceAll('.', '\\.')}\\b`, 'm')); // the version being released has an entry
    expect(/^## (\d+\.\d+\.\d+)/m.exec(read('CHANGELOG.md'))![1]).toBe(PKG_VERSION); // and it is the newest one
    expect((JSON.parse(read('package.json')) as { license: string }).license).toBe('MIT');
  });

  it('bin key is the command name BIN_NAME (not the scoped PKG_NAME) and points at dist/cli.js', () => {
    expect(PKG.bin).toEqual({ [BIN_NAME]: 'dist/cli.js' });
    expect(BIN_NAME).toBe('agentbudget');
    expect(PKG_NAME).toBe(`@pybackenddev/${BIN_NAME}`);
    expect(Object.keys(PKG.bin)).not.toContain(PKG_NAME);
  });

  it('is a scoped package published publicly (npm rejected the unscoped names): publishConfig.access is public', () => {
    expect(PKG_NAME).toMatch(/^@[a-z0-9-]+\/[a-z0-9-]+$/);
    expect((JSON.parse(read('package.json')) as { publishConfig?: unknown }).publishConfig).toEqual({ access: 'public' });
    const lock = JSON.parse(read('package-lock.json')) as { name: string; packages: Record<string, { name: string }> };
    expect(lock.name).toBe(PKG_NAME);
    expect(lock.packages['']!.name).toBe(PKG_NAME);
  });

  it('engines.node equals NODE_FLOOR; @types/node is pinned to the runtime floor major', () => {
    expect(PKG.engines.node).toBe(NODE_FLOOR);
    expect(PKG.devDependencies['@types/node']).toMatch(/^\^22\./);
  });

  it('files allowlist and prepublishOnly (build + test) are set', () => {
    expect([...PKG.files].sort()).toEqual(['LICENSE', 'README.md', 'dist']);
    expect(PKG.scripts.prepublishOnly).toBe('npm run build && npm test');
  });

  it('runtime dependencies are exactly zod and @modelcontextprotocol/sdk; the OpenCode plugin is an optional peer + dev dep', () => {
    expect(Object.keys(PKG.dependencies).sort()).toEqual(['@modelcontextprotocol/sdk', 'zod']);
    expect(PKG.peerDependencies).toEqual({ '@opencode/plugin': PKG.devDependencies['@opencode/plugin'] });
    expect(PKG.peerDependenciesMeta['@opencode/plugin']).toEqual({ optional: true });
  });

  it('points repository, homepage and bugs at https://github.com/pybackenddev/agentbudget (exact, normalised)', () => {
    const j = JSON.parse(read('package.json')) as { repository?: { type?: string; url?: string }; homepage?: string; bugs?: { url?: string } };
    expect(j.repository?.type).toBe('git');
    expect(j.repository?.url?.replace(/^git\+/, '').replace(/\.git$/, '')).toBe(REPO_URL);
    expect(j.repository?.url).toBe(`git+${REPO_URL}.git`);
    expect(j.homepage).toBe(`${REPO_URL}#readme`);
    expect(j.bugs?.url).toBe(`${REPO_URL}/issues`);
  });

  it('CHANGELOG names the package and no longer carries the resolved repository TODO, but keeps the open publish notes', () => {
    const log = read('CHANGELOG.md');
    expect(log).not.toContain('TODO(human): final package name');
    expect(log).not.toContain('TODO(human): repository URL');
    expect(log).not.toMatch(/no remote yet|no `repository`/);
    expect(log).toContain(`\`${PKG_NAME}\``);
    expect(log).toMatch(/too similar/); // why the name is scoped
    expect(log).toContain(REPO_URL);
    expect(log).toMatch(/trusted publish/i);
    expect(log).toMatch(/public/i);
    expect(log).toMatch(/tag[^\n]*(this exact|exact)[^\n]*repo|exact repo[^\n]*tag/i);
  });
});

describe('src/meta.ts (single source for name, version and command recognition)', () => {
  const sub = ['statusline', 'statusline --silent', 'statusline --chain', 'hook'];

  it('OUR_COMMAND_RE recognises every command form built from PKG_NAME/BIN_NAME', () => {
    for (const s of sub) {
      for (const c of [`${BIN_NAME} ${s}`, `npx ${PKG_NAME} ${s}`, `npx -y ${PKG_NAME} ${s}`, `node "/usr/lib/node_modules/${PKG_NAME}/dist/cli.js" ${s}`]) {
        expect(OUR_COMMAND_RE.test(c), c).toBe(true);
      }
    }
  });

  it('init installs commands that OUR_COMMAND_RE accepts (otherwise init refuses to install after a rename)', () => {
    const cliPath = `/opt/lib/node_modules/${PKG_NAME}/dist/cli.js`;
    for (const mode of ['compact', 'silent', 'chain'] as Mode[]) {
      const p = planInstall({}, { cliPath, mode, nowSec: 1, statusline: true, hook: true, state: null });
      const sl = (p.next.statusLine as { command: string }).command;
      expect(OUR_COMMAND_RE.test(sl), sl).toBe(true);
    }
  });

  it('a scoped name matches only when its own directory directly contains dist (`@scope/name` form)', () => {
    const re = ourCommandRe(['@scope/tool', 'agent-budget']);
    for (const c of [
      'node "/usr/lib/node_modules/@scope/tool/dist/cli.js" hook',
      'node "/h/.npm/_npx/ab/node_modules/@scope/tool/dist/cli.js" statusline --chain',
      '@scope/tool hook', 'npx -y @scope/tool statusline',
      'node "/x/agent-budget/dist/cli.js" hook',
    ]) expect(re.test(c), c).toBe(true);
    for (const c of [
      'node "/usr/lib/node_modules/@scope/tool/other/dist/cli.js" hook',
      'node "/usr/lib/node_modules/@scope/tool-notes/other/dist/cli.js" hook',
      'node "/usr/lib/node_modules/@other/tool/dist/cli.js" hook',
    ]) expect(re.test(c), c).toBe(false);
  });

  it('OUR_COMMAND_RE stays anchored: foreign and composite commands are not ours', () => {
    for (const c of [`ccusage statusline; ${BIN_NAME} statusline`, `${BIN_NAME} statusline --evil`, 'ccusage statusline', `echo ${BIN_NAME} hook`]) {
      expect(OUR_COMMAND_RE.test(c), c).toBe(false);
    }
  });

  it('the MCP server reports PKG_VERSION, not a second hard-coded literal', () => {
    expect(read('src/mcp/server.ts')).toContain('version: PKG_VERSION');
    expect(read('src/mcp/server.ts')).not.toMatch(/version:\s*'\d/);
  });
});

describe('built CLI', () => {
  it('dist/cli.js starts with the node shebang', () => {
    requireFreshBuild();
    expect(read('dist/cli.js').split('\n')[0]).toBe('#!/usr/bin/env node');
  });
});

describe('LICENSE', () => {
  it('is MIT', () => {
    expect(read('LICENSE').startsWith('MIT License')).toBe(true);
  });
});

/** Findings of the no-network scan over one source text (comments stripped; node:child_process is fine). */
function networkUse(src: string): string[] {
  const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
  const out: string[] = [];
  // Blank string/template contents so prose like 'could not fetch it' is not a hit (module specifiers are checked on `code`).
  const bare = code.replace(/'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g, '""');
  const ref = /(?<![\w.$])fetch(?![\w$])(\s*\()?/.exec(bare);
  if (ref) out.push(ref[1] ? 'fetch(' : 'fetch reference'); // a call, or e.g. `const f = fetch`
  if (/\b(?:globalThis|window|self)\s*(?:\.\s*fetch(?![\w$])|\[\s*['"`]fetch['"`]\s*\])/.test(code)) out.push('global fetch');
  if (/\bXMLHttpRequest\b|\bnew\s+WebSocket\b/.test(code)) out.push('browser network API');
  const mod = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"](?:node:)?(http|https|http2|net|dns|tls|dgram)(?:\/[\w-]+)?['"]/g;
  for (const m of code.matchAll(mod)) out.push(`import of ${m[1]}`);
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : p.endsWith('.ts') ? [p] : [];
  });
}

describe('no network use in src/ (the bundle inlines zod, whose https:// schema URLs are not network calls)', () => {
  it('the scanner flags fetch( and network imports and ignores child_process, comments and plain strings', () => {
    expect(networkUse(`const r = await fetch('x');`)).toEqual(['fetch(']);
    for (const m of ['node:http', 'node:https', 'node:net', 'node:dns', 'node:tls', 'node:dgram', 'https', 'node:dns/promises']) {
      expect(networkUse(`import x from '${m}';`), m).toHaveLength(1);
      expect(networkUse(`const x = await import("${m}");`), m).toHaveLength(1);
      expect(networkUse(`const x = require('${m}');`), m).toHaveLength(1);
    }
    expect(networkUse(`import { spawn } from 'node:child_process';\n// fetch( the data via node:https\n/* fetch( */ const u = 'https://x';`)).toEqual([]);
    expect(networkUse('const prefetch = 1; ledger.fetch_all();')).toEqual([]);
  });

  it('the scanner also flags globalThis/window/self.fetch and a bare `fetch` reference, but not look-alikes', () => {
    for (const src of [
      'const r = globalThis.fetch(u);', 'const f = window.fetch;', 'self.fetch(u)', 'globalThis . fetch', "globalThis['fetch'](u)",
      'const f = fetch;', 'run(fetch)', 'const { x } = { fetch }; ', 'export default fetch', 'const g = (fetch);', 'x = fetch\n',
    ]) expect(networkUse(src), src).not.toEqual([]);
    for (const src of [
      'const prefetch = 1;', 'prefetch(x)', 'fetchSomething(1)', 'const fetchCount = 2;', 'obj.fetch(x)', 'ledger.fetch_all()',
      '// fetch( or globalThis.fetch in a comment', '/* const f = fetch; */', "const s = 'could not fetch the data';",
      'const t = `retry fetch later`;', 'const $fetch = 1;', 'refetch();', 'fetch_all();', 'myglobalThis.fetchIt();',
    ]) expect(networkUse(src), src).toEqual([]);
  });

  it('src/ has no fetch( and imports none of node:http, https, net, dns, tls, dgram', () => {
    const files = sourceFiles(join(ROOT, 'src'));
    expect(files.length).toBeGreaterThan(10);
    const found = files.flatMap((f) => networkUse(readFileSync(f, 'utf8')).map((x) => `${relative(ROOT, f)}: ${x}`));
    expect(found).toEqual([]);
  });
});

describe('scripts/smoke.sh (the check CI runs on the Node floor)', () => {
  it('passes against the built CLI on this Node, with a clean stdout/stderr and exit 0', () => {
    requireFreshBuild();
    const home = mkdtempSync(join(tmpdir(), 'agentbudget-smoke-home-'));
    try {
      const r = spawnSync('bash', [join(ROOT, 'scripts', 'smoke.sh'), join(ROOT, 'dist', 'cli.js')], {
        env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8', timeout: 60_000,
      });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain(`node ${process.version}`);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('fails (non-zero) when the CLI writes to stderr', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentbudget-smoke-bad-'));
    try {
      const r = spawnSync('bash', [join(ROOT, 'scripts', 'smoke.sh'), join(dir, 'missing.js')], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } });
      expect(r.status).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; id?: string; if?: string };
type Job = {
  needs?: string | string[]; steps: Step[]; permissions?: Record<string, string>;
  strategy?: { matrix: { os: string[]; node: Array<string | number> } }; 'runs-on'?: string;
};
const wf = (name: string): { on: unknown; permissions?: Record<string, string>; jobs: Record<string, Job> } =>
  parse(read(`.github/workflows/${name}`)) as never;
const stepsOf = (w: { jobs: Record<string, Job> }): Step[] => Object.values(w.jobs).flatMap((j) => j.steps);

describe('GitHub workflows (cannot run here: parsed and cross-checked instead)', () => {
  let ci: ReturnType<typeof wf>;
  let release: ReturnType<typeof wf>;
  beforeAll(() => { ci = wf('ci.yml'); release = wf('release.yml'); });
  it('ci runs on pushes to main AND master, and on pull requests', () => {
    const on = ci.on as { push: { branches: string[] }; pull_request: unknown };
    expect([...on.push.branches].sort()).toEqual(['main', 'master']);
    expect('pull_request' in on).toBe(true);
  });

  it('parse as YAML with jobs', () => {
    expect(Object.keys(ci.jobs)).toEqual(['test', 'floor']);
    expect(Object.keys(release.jobs)).toEqual(['publish']);
  });

  it('only call npm scripts that exist in package.json', () => {
    for (const w of [ci, release]) {
      for (const s of stepsOf(w)) {
        for (const m of (s.run ?? '').matchAll(/npm run ([\w:-]+)/g)) expect(PKG.scripts, `npm run ${m[1]}`).toHaveProperty(m[1]!);
        if (/npm (?:run )?test\b/.test(s.run ?? '')) expect(PKG.scripts).toHaveProperty('test');
      }
    }
  });

  it('runs the perf suite as one non-blocking step on ubuntu + Node 24, after `npm test`, and never in release.yml', () => {
    const steps = ci.jobs.test!.steps as Array<Step & { 'continue-on-error'?: boolean; name?: string }>;
    const perf = steps.filter((s) => /npm run test:perf\b/.test(s.run ?? ''));
    expect(perf).toHaveLength(1);
    expect(stepsOf(ci).filter((s) => /test:perf/.test(s.run ?? ''))).toHaveLength(1);
    expect(perf[0]!['continue-on-error']).toBe(true);
    expect(perf[0]!.if).toMatch(/ubuntu-latest/);
    expect(perf[0]!.if).toMatch(/matrix\.node == '24'/);
    expect(steps.findIndex((s) => /^npm test$/.test(s.run ?? ''))).toBeGreaterThanOrEqual(0);
    expect(steps.indexOf(perf[0]!)).toBeGreaterThan(steps.findIndex((s) => /^npm test$/.test(s.run ?? '')));
    expect(read('.github/workflows/release.yml')).not.toMatch(/perf/i);
  });

  it('test:perf uses its own config; the default config excludes tests/perf and `npm test` does not run it', () => {
    expect(PKG.scripts['test:perf']).toBe('vitest run --config vitest.perf.config.ts');
    expect(PKG.scripts.test).toBe('vitest run');
    expect(PKG.scripts.prepublishOnly).not.toMatch(/perf/);
    expect(read('vitest.config.ts')).toMatch(/exclude:[^\n]*tests\/perf\/\*\*/);
    const perfCfg = read('vitest.perf.config.ts');
    expect(perfCfg).toMatch(/fileParallelism:\s*false/);
    expect(perfCfg).toMatch(/tests\/perf\/\*\*\/\*\.perf\.test\.ts/);
    // the perf file name must not match the default include (tests/**/*.test.ts) except through the exclude above
    expect(existsSync(join(ROOT, 'tests/perf/hook-latency.perf.test.ts'))).toBe(true);
    expect(PKG.files).not.toContain('tests');
  });

  it('only run scripts/ files that exist', () => {
    for (const w of [ci, release]) {
      for (const s of stepsOf(w)) {
        for (const m of (s.run ?? '').matchAll(/\bscripts\/[\w.-]+/g)) expect(existsSync(join(ROOT, m[0])), m[0]).toBe(true);
      }
    }
  });

  it('pin every third-party action to a major version tag', () => {
    const uses = [ci, release].flatMap(stepsOf).flatMap((s) => (s.uses ? [s.uses] : []));
    expect(uses.length).toBeGreaterThan(3);
    for (const u of uses) expect(u, u).toMatch(/^actions\/[\w-]+@v\d+$/);
  });

  it('ci: matrix is Node 22.x and 24 on ubuntu and macos; runs npm ci, typecheck, build and test', () => {
    const m = ci.jobs.test!.strategy!.matrix;
    expect(m.os).toEqual(['ubuntu-latest', 'macos-latest']);
    expect(m.node.map(String)).toEqual(['22.x', '24']);
    const runs = ci.jobs.test!.steps.map((s) => s.run ?? '').join('\n');
    for (const c of ['npm ci', 'npm run typecheck', 'npm run build', 'npm test']) expect(runs, c).toContain(c);
    expect(ci.jobs.test!.steps.some((s) => s.uses?.startsWith('actions/upload-artifact@'))).toBe(true);
  });

  it('ci: the floor job smoke-tests the built dist/cli.js on the engines floor, read from package.json (== NODE_FLOOR), never hard-coded', () => {
    const floor = ci.jobs.floor!;
    expect(floor.needs).toBe('test');
    expect(floor.steps.some((s) => s.uses?.startsWith('actions/download-artifact@'))).toBe(true);
    const resolver = floor.steps.find((s) => s.id === 'floor')!;
    expect(resolver.run).toContain('engines.node');
    // Run the exact resolver the workflow runs and compare it with NODE_FLOOR.
    const expr = /node -p "([^"]+)"/.exec(resolver.run!)![1]!;
    const r = spawnSync(process.execPath, ['-p', expr], { cwd: ROOT, encoding: 'utf8' });
    expect(r.stdout.trim()).toBe(`${NODE_FLOOR.replace('>=', '')}.0`);
    const setup = floor.steps.find((s) => s.uses?.startsWith('actions/setup-node@'))!;
    expect(setup.with!['node-version']).toBe('${{ steps.floor.outputs.version }}');
    expect(floor.steps.map((s) => s.run ?? '').join('\n')).toMatch(/scripts\/smoke\.sh dist\/cli\.js/);
    expect(read('.github/workflows/ci.yml')).not.toMatch(/22\.13/);
  });

  it('release: tag v* only, OIDC trusted publishing (id-token write on the job, contents read), provenance publish, NO stored token', () => {
    expect(release.on).toEqual({ push: { tags: ['v*'] } });
    expect(release.permissions).toEqual({ contents: 'read' });
    const job = release.jobs.publish!;
    expect(job.permissions).toEqual({ 'id-token': 'write', contents: 'read' });
    const text = read('.github/workflows/release.yml');
    expect(text).toContain('npm publish --provenance --access public');
    expect(text).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|secrets\./);
    const runs = stepsOf(release).map((s) => s.run ?? '').join('\n');
    for (const c of ['npm ci', 'npm test']) expect(runs, c).toContain(c);
    const setup = job.steps.find((s) => s.uses?.startsWith('actions/setup-node@'))!;
    expect(setup.with).toMatchObject({ 'node-version': '24', 'registry-url': 'https://registry.npmjs.org' });
    expect(setup.uses).toBe('actions/setup-node@v4'); // v4 has no package-manager-cache input (v5+); it only caches when `cache:` is set
    expect(setup.with).not.toHaveProperty('cache');
  });

  const FLOOR_STEP = (): { idx: number; run: string } => {
    const steps = release.jobs.publish!.steps;
    const idx = steps.findIndex((s) => /npm install --global 'npm@\^11\.5\.1'/.test(s.run ?? ''));
    return { idx, run: steps[idx]?.run ?? '' };
  };

  it('release: an npm/node floor step (npm >= 11.5.1, node >= 22.14) runs before tests and publish and fails with a clear message', () => {
    const steps = release.jobs.publish!.steps;
    const { idx, run } = FLOOR_STEP();
    const publish = steps.findIndex((s) => /^npm publish\b/m.test(s.run ?? ''));
    const tests = steps.findIndex((s) => /^npm test$/m.test(s.run ?? ''));
    expect(idx, 'no `npm install --global npm@^11.5.1` step').toBeGreaterThanOrEqual(0);
    expect(idx).toBeLessThan(publish);
    expect(tests).toBeGreaterThanOrEqual(0);
    expect(tests).toBeLessThan(publish);
    expect(run).toContain('npm --version');
    expect(run).toContain('node --version');
    expect(/node -e '([^']+)'/.exec(run)?.[1], 'floor check must be a single-quoted `node -e`').toBeDefined();
    const check = (npm: string, node: string): { status: number | null; stderr: string } => {
      const expr = /node -e '([^']+)'/.exec(run)![1]!;
      return spawnSync(process.execPath, ['-e', expr, npm, node], { encoding: 'utf8' });
    };
    expect(check('11.5.1', 'v22.14.0').status).toBe(0);
    expect(check('11.6.0', 'v24.1.0').status).toBe(0);
    expect(check('12.0.0', '22.14.0').status).toBe(0);
    const oldNpm = check('10.9.2', 'v24.1.0');
    expect(oldNpm.status).not.toBe(0);
    expect(oldNpm.stderr).toMatch(/npm 10\.9\.2 .*11\.5\.1/);
    expect(check('11.5.0', 'v24.1.0').status).not.toBe(0);
    const oldNode = check('11.5.1', 'v22.13.0');
    expect(oldNode.status).not.toBe(0);
    expect(oldNode.stderr).toMatch(/node 22\.13\.0 .*22\.14/);
    // the step wires the real versions in, rather than hard-coding them
    expect(run).toMatch(/\$\(npm --version\)/);
    expect(run).toMatch(/\$\(node --version\)/);
  });

  it('release: the tag-vs-version check, the repository.url guard and the version floor all come before publish; tests run before publish', () => {
    const steps = release.jobs.publish!.steps;
    const publish = steps.findIndex((s) => /^npm publish\b/m.test(s.run ?? ''));
    const tagCheck = steps.findIndex((s) => /GITHUB_REF_NAME/.test(s.run ?? ''));
    expect(tagCheck).toBeGreaterThanOrEqual(0);
    expect(tagCheck).toBeLessThan(publish);
    expect(steps.findIndex((s) => /repository\.url/.test(s.run ?? ''))).toBeLessThan(publish);
    expect(steps.findIndex((s) => /^npm test$/m.test(s.run ?? ''))).toBeLessThan(publish);
  });

  it('no doc tells anyone to create an npm token secret any more (publishing is OIDC trusted publishing)', () => {
    for (const f of ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', '.github/workflows/release.yml']) {
      expect(read(f), f).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN/);
    }
    expect(read('CONTRIBUTING.md')).toMatch(/trusted publish/i);
  });

  it('release: a guard step fails early, before publish, when package.json has no repository.url (provenance needs it)', () => {
    const steps = release.jobs.publish!.steps;
    const guard = steps.findIndex((s) => /repository\.url/.test(s.run ?? '') && /process\.exit\(1\)|exit 1/.test(s.run ?? ''));
    const publish = steps.findIndex((s) => /^npm publish\b/m.test(s.run ?? ''));
    expect(guard, 'no repository.url guard step in release.yml').toBeGreaterThanOrEqual(0);
    expect(guard).toBeLessThan(publish);
    const run = steps[guard]!.run!;
    expect(run).toContain('repository.url');
    expect(run).toContain('https://github.com/<owner>/<repo>');
    expect(run).toMatch(/no network|node -e/);
  });

  it('release: the guard expression exits non-zero without repository.url and zero with one (run for real, no network)', () => {
    const steps = release.jobs.publish!.steps;
    const run = steps.find((s) => /repository\.url/.test(s.run ?? ''))!.run!;
    const expr = /node -e '([^']+)'/.exec(run)?.[1];
    expect(expr, 'guard must be a single-quoted `node -e \'...\'`').toBeDefined();
    const dir = mkdtempSync(join(tmpdir(), 'agentbudget-guard-'));
    try {
      const exec = (): number | null => spawnSync(process.execPath, ['-e', expr!], { cwd: dir, encoding: 'utf8' }).status;
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
      expect(exec()).not.toBe(0);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', repository: {} }));
      expect(exec()).not.toBe(0);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', repository: { type: 'git', url: 'git+https://github.com/o/r.git' } }));
      expect(exec()).toBe(0);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', repository: 'https://github.com/o/r' }));
      expect(exec()).toBe(0);
      // The real package.json passes the guard; the same file with `repository` removed does not.
      const real = JSON.parse(read('package.json')) as Record<string, unknown>;
      writeFileSync(join(dir, 'package.json'), JSON.stringify(real));
      expect(exec(), 'the real package.json must pass the release guard').toBe(0);
      delete real.repository;
      writeFileSync(join(dir, 'package.json'), JSON.stringify(real));
      expect(exec(), 'the real package.json without repository must fail the guard').not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('release.yml header says repository.url is satisfied (with the exact repo) and documents the npm Trusted Publishing setup', () => {
    const header = read('.github/workflows/release.yml').split('\n').filter((l) => l.startsWith('#')).join('\n');
    expect(header).toContain('repository.url');
    expect(header).toContain(REPO_URL);
    expect(header).toMatch(/repository\.url[^\n]*(satisfied|is set)/i);
    expect(header).not.toContain('https://github.com/<owner>/<repo>');
    expect(header).toMatch(/Trusted Publish/i);
    expect(header).toMatch(/OIDC/);
    expect(header).toMatch(/no (stored )?(npm )?token/i);
    for (const k of ['pybackenddev', 'agentbudget', 'release.yml', '2 days', '0.1.1', 'public', 'exact']) expect(header, k).toMatch(new RegExp(k, 'i'));
    expect(header).toMatch(/PUBLIC repository/);
    expect(read('CHANGELOG.md')).toMatch(/exact/i);
  });

  it('release: refuses a tag that does not match package.json version', () => {
    expect(read('.github/workflows/release.yml')).toMatch(/GITHUB_REF_NAME/);
  });
});
