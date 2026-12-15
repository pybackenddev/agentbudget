import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const DEMO = join(ROOT, 'scripts', 'demo.sh');

function runDemo(env: NodeJS.ProcessEnv): { stdout: string; stderr: string; status: number | null } {
  const r = spawnSync('bash', [DEMO], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 60_000 });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

describe('scripts/demo.sh', () => {
  it('exits 0, shows the warning and forecast, and never touches HOME or the caller-provided paths', () => {
    const home = mkdtempSync(join(tmpdir(), 'agent-budget-demo-home-'));
    const outside = mkdtempSync(join(tmpdir(), 'agent-budget-demo-outside-'));
    try {
      const r = runDemo({
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        AGENT_BUDGET_DB: join(outside, 'ledger.db'),
        AGENT_BUDGET_CONFIG: join(outside, 'config.json'),
      });
      expect(r.stderr).toBe('');
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('[agent-budget] WARNING:');
      expect(r.stdout).toContain('limit in ~');
      expect(r.stdout).toContain('claude-code');
      // The temp "real" HOME is untouched: no ~/.claude (so no settings.json), nothing at all.
      expect(existsSync(join(home, '.claude'))).toBe(false);
      expect(readdirSync(home)).toEqual([]);
      // ...and so are the paths the caller's environment pointed at.
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('is safe with a bare environment (no AGENT_BUDGET_* set) and cleans up after itself', () => {
    const home = mkdtempSync(join(tmpdir(), 'agent-budget-demo-home-'));
    const tmp = mkdtempSync(join(tmpdir(), 'agent-budget-demo-tmp-'));
    try {
      const r = runDemo({ HOME: home, TMPDIR: tmp });
      expect(r.status).toBe(0);
      expect(readdirSync(home)).toEqual([]);
      expect(readdirSync(tmp)).toEqual([]); // its own mktemp dir was removed
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('prints the same daily line in every time zone (TZ is pinned)', () => {
    const home = mkdtempSync(join(tmpdir(), 'agent-budget-demo-home-'));
    try {
      const daily = (tz: string): string => {
        const r = runDemo({ HOME: home, TZ: tz });
        expect(r.status, `${tz}: ${r.stderr}`).toBe(0);
        const line = r.stdout.split('\n').find((l) => /^claude-code\s+daily\s/.test(l));
        expect(line, `${tz}: no daily row`).toBeDefined();
        return line!;
      };
      const utc = daily('UTC');
      expect(utc).toMatch(/\$0\.50/);
      expect(daily('America/Anchorage')).toBe(utc);
      expect(daily('Pacific/Kiritimati')).toBe(utc);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
