import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { onStdinGone } from '../src/commands/mcp.js';
import { openLedger } from '../src/core/ledger.js';
import { seedCost, seedPlan, tmpDb } from './helpers.js';

const CLI = resolve(import.meta.dirname, '..', 'dist', 'cli.js');
const NOW = 1_700_006_400 + 43_200;
const RESET = NOW + 7200;

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

interface Ctx { client: Client; db: string; dir: string; stderr: () => string }

/** Spawn the BUILT server over stdio with an isolated HOME/db/config/clock. Always closed in afterEach. */
async function connect(o: { config?: unknown | string; seed?: (db: string) => void } = {}): Promise<Ctx> {
  const d = tmpDb();
  const home = mkdtempSync(join(tmpdir(), 'agent-budget-home-'));
  cleanups.push(() => { d.cleanup(); rmSync(home, { recursive: true, force: true }); });
  const dir = dirname(d.path);
  const cfg = join(dir, 'config.json');
  if (o.config !== undefined) writeFileSync(cfg, typeof o.config === 'string' ? o.config : JSON.stringify(o.config));
  o.seed?.(d.path);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mcp'],
    env: { PATH: process.env.PATH ?? '', HOME: home, AGENT_BUDGET_DB: d.path, AGENT_BUDGET_CONFIG: cfg, AGENT_BUDGET_NOW: String(NOW) },
    stderr: 'pipe',
  });
  let err = '';
  transport.stderr?.on('data', (c: Buffer) => { err += c.toString(); });
  const client = new Client({ name: 'test', version: '0.0.0' });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return { client, db: d.path, dir, stderr: () => err };
}

function seed(f: (l: ReturnType<typeof openLedger>) => void): (db: string) => void {
  return (db) => { const l = openLedger(db); try { f(l); } finally { l.close(); } };
}
const text = (r: unknown): string => ((r as { content: Array<{ text: string }> }).content[0]!).text;

describe('mcp e2e (built dist, stdio)', () => {
  it('lists exactly the tools get_remaining_budget and get_forecast', async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['get_forecast', 'get_remaining_budget']);
    for (const t of tools) expect(t.description).toContain('`asOf` is the epoch-second time of the newest snapshot behind each agent\'s numbers; compare with `generatedAt` to judge staleness.');
    expect(tools.find((t) => t.name === 'get_forecast')!.description).toContain('Budgets with no limit or hard cap are omitted.');
  });

  it('get_remaining_budget on an empty ledger returns agents [] (not an error)', async () => {
    const { client } = await connect();
    const r = await client.callTool({ name: 'get_remaining_budget', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ agents: [], generatedAt: NOW });
    expect(JSON.parse(text(r))).toEqual(r.structuredContent);
  });

  it('seeded claude-code 5h 42% and opencode session $1.50 with sessionUsd 5: both agents, and {agent:"opencode"} filters', async () => {
    const { client } = await connect({
      config: { budgets: { sessionUsd: 5 } },
      seed: seed((l) => { seedPlan(l, NOW - 60, { five: [42, RESET] }); seedCost(l, NOW - 30, 's1', 1.5, 'opencode'); }),
    });
    const all = (await client.callTool({ name: 'get_remaining_budget', arguments: {} })).structuredContent as {
      agents: Array<{ agent: string; budgets: Array<{ scope: string; unit: string; used: number; remaining: number | null }> }>;
    };
    expect(all.agents.map((a) => a.agent)).toEqual(['claude-code', 'opencode']);
    expect(all.agents[0]!.budgets[0]).toMatchObject({ scope: 'five_hour', unit: 'percent', used: 42, remaining: 58 });
    const oc = (await client.callTool({ name: 'get_remaining_budget', arguments: { agent: 'opencode' } })).structuredContent as typeof all;
    expect(oc.agents).toHaveLength(1);
    expect(oc.agents[0]!.agent).toBe('opencode');
    expect(oc.agents[0]!.budgets.find((b) => b.scope === 'session')).toMatchObject({ unit: 'usd', used: 1.5, remaining: 3.5 });
  });

  it('asOf is the newest snapshot ts per agent in both tools; an old snapshot is far below generatedAt', async () => {
    const OLD = NOW - 4 * 3600;
    const { client } = await connect({
      config: { budgets: { sessionUsd: 5 } },
      seed: seed((l) => {
        seedPlan(l, OLD - 600, { five: [30, RESET] });
        seedPlan(l, OLD, { five: [42, RESET] });
        seedCost(l, NOW - 30, 's1', 1.5, 'opencode');
      }),
    });
    type V = { generatedAt: number; agents: Array<{ agent: string; asOf: number | null }> };
    const rem = (await client.callTool({ name: 'get_remaining_budget', arguments: {} })).structuredContent as V;
    expect(rem.agents.map((a) => [a.agent, a.asOf])).toEqual([['claude-code', OLD], ['opencode', NOW - 30]]);
    expect(rem.generatedAt - rem.agents[0]!.asOf!).toBe(4 * 3600);
    const fc = (await client.callTool({ name: 'get_forecast', arguments: {} })).structuredContent as V;
    expect(fc.agents.find((a) => a.agent === 'claude-code')!.asOf).toBe(OLD);
    expect(fc.agents.find((a) => a.agent === 'opencode')!.asOf).toBe(NOW - 30);
    const oc = (await client.callTool({ name: 'get_remaining_budget', arguments: { agent: 'opencode' } })).structuredContent as V;
    expect(oc.agents.map((a) => [a.agent, a.asOf])).toEqual([['opencode', NOW - 30]]);
  });

  it('session_id selects that session and an empty session_id is treated as absent', async () => {
    const { client } = await connect({
      config: { budgets: { sessionUsd: 5 } },
      seed: seed((l) => { seedCost(l, NOW - 60, 'a', 1, 'opencode'); seedCost(l, NOW - 30, 'b', 2, 'opencode'); }),
    });
    const used = async (sid: string | undefined): Promise<number | undefined> => {
      const r = await client.callTool({ name: 'get_remaining_budget', arguments: { agent: 'opencode', ...(sid === undefined ? {} : { session_id: sid }) } });
      const v = r.structuredContent as { agents: Array<{ budgets: Array<{ scope: string; used: number }> }> };
      return v.agents[0]?.budgets.find((b) => b.scope === 'session')?.used;
    };
    expect(await used('a')).toBe(1);
    expect(await used('')).toBe(await used(undefined));
    expect(await used('nope')).toBeUndefined();
  });

  it('get_forecast with 3+ seeded snapshots returns status "ok" and a numeric secondsToLimit', async () => {
    const { client } = await connect({
      seed: seed((l) => { for (const [i, pct] of [10, 20, 30, 40].entries()) seedPlan(l, NOW - 3600 + i * 1200, { five: [pct, RESET] }); }),
    });
    const r = await client.callTool({ name: 'get_forecast', arguments: { agent: 'claude-code' } });
    expect(r.isError).toBeFalsy();
    const f = (r.structuredContent as { agents: Array<{ forecasts: Array<{ scope: string; status: string; secondsToLimit: unknown }> }> }).agents[0]!.forecasts[0]!;
    expect(f).toMatchObject({ scope: 'five_hour', status: 'ok' });
    expect(typeof f.secondsToLimit).toBe('number');
  });

  it('an unknown agent value (or unknown key) is rejected with a tool error and the server keeps serving', async () => {
    const { client } = await connect();
    for (const [name, args] of [['get_remaining_budget', { agent: 'gemini' }], ['get_forecast', { agent: 'gemini' }], ['get_forecast', { bogus: 1 }]] as const) {
      const bad = await client.callTool({ name, arguments: args });
      expect(bad.isError).toBe(true);
      expect(text(bad)).toContain('Invalid arguments');
    }
    const ok = await client.callTool({ name: 'get_remaining_budget', arguments: {} });
    expect(ok.isError).toBeFalsy();
  });

  it('never writes non-protocol bytes to stdout: a corrupt config still lets the tools respond, and stderr stays quiet', async () => {
    const ctx = await connect({ config: '{ "budgets": { "sessionUsd": ', seed: seed((l) => seedPlan(l, NOW - 60, { five: [42, RESET] })) });
    const r = await ctx.client.callTool({ name: 'get_remaining_budget', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect((r.structuredContent as { agents: unknown[] }).agents).toHaveLength(1);
    expect(ctx.stderr()).not.toContain('ExperimentalWarning');
  });

  it('a ledger failure becomes a short tool error, is logged, and the next call still works', async () => {
    const ctx = await connect();
    writeFileSync(ctx.db, Buffer.alloc(4096, 7)); // corrupt the db file under the running server
    const bad = await ctx.client.callTool({ name: 'get_remaining_budget', arguments: {} });
    expect(bad.isError).toBe(true);
    expect(text(bad).length).toBeLessThan(200);
    const log = join(ctx.dir, 'errors.log');
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf8')).toContain('[mcp:get_remaining_budget]');
    rmSync(ctx.db);
    const ok = await ctx.client.callTool({ name: 'get_remaining_budget', arguments: {} });
    expect(ok.isError).toBeFalsy();
  });

  it('does not write to the ledger (read-only tools)', async () => {
    const ctx = await connect({ seed: seed((l) => seedPlan(l, NOW - 60, { five: [42, RESET] })) });
    await ctx.client.callTool({ name: 'get_remaining_budget', arguments: {} });
    await ctx.client.callTool({ name: 'get_forecast', arguments: {} });
    const l = openLedger(ctx.db);
    try { expect(l.recent({})).toHaveLength(1); } finally { l.close(); }
  });
});

describe('mcp process hygiene (built dist)', () => {
  it('stdout carries only JSON-RPC frames, stderr is empty, and the process exits 0 when stdin closes', async () => {
    const d = tmpDb();
    const home = mkdtempSync(join(tmpdir(), 'agent-budget-home-'));
    cleanups.push(() => { d.cleanup(); rmSync(home, { recursive: true, force: true }); });
    const child = spawn(process.execPath, [CLI, 'mcp'], {
      env: { PATH: process.env.PATH ?? '', HOME: home, AGENT_BUDGET_DB: d.path, AGENT_BUDGET_NOW: String(NOW) },
    });
    cleanups.push(() => { child.kill('SIGKILL'); });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    const exited = new Promise<number | null>((res) => child.on('close', res));
    const frames = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_remaining_budget', arguments: {} } },
    ];
    child.stdin.write(frames.map((f) => `${JSON.stringify(f)}\n`).join(''));
    // wait for the tools/call response before hanging up, so EOF cannot race the answer
    for (let i = 0; i < 200 && !out.includes('"id":2'); i++) await new Promise((r) => setTimeout(r, 25));
    child.stdin.end();
    expect(await exited).toBe(0);
    const lines = out.split('\n').filter((l) => l !== '');
    expect(lines).toHaveLength(2);
    for (const l of lines) expect(JSON.parse(l)).toMatchObject({ jsonrpc: '2.0' });
    expect(err).toBe('');
  });

  it('stdin destroyed without a protocol goodbye -> exits 0, no orphan; a garbage frame is logged to errors.log, never stdout', async () => {
    const d = tmpDb();
    const home = mkdtempSync(join(tmpdir(), 'agent-budget-home-'));
    cleanups.push(() => { d.cleanup(); rmSync(home, { recursive: true, force: true }); });
    const child = spawn(process.execPath, [CLI, 'mcp'], {
      env: { PATH: process.env.PATH ?? '', HOME: home, AGENT_BUDGET_DB: d.path, AGENT_BUDGET_NOW: String(NOW) },
    });
    cleanups.push(() => { child.kill('SIGKILL'); });
    let out = '';
    let err = '';
    child.stdout.on('data', (c: Buffer) => { out += c.toString(); });
    child.stderr.on('data', (c: Buffer) => { err += c.toString(); });
    const exited = new Promise<number | null>((res) => child.on('close', res));
    child.stdin.write('this is not json-rpc\n');
    const log = join(dirname(d.path), 'errors.log');
    for (let i = 0; i < 200 && !existsSync(log); i++) await new Promise((r) => setTimeout(r, 25));
    expect(readFileSync(log, 'utf8')).toContain('[mcp:protocol]');
    child.stdin.destroy();
    expect(await exited).toBe(0);
    expect(out).toBe('');
    expect(err).toBe('');
  });

  it('onStdinGone fires once-per-event on end OR a bare close (no end)', () => {
    for (const ev of ['end', 'close']) {
      const e = new EventEmitter();
      let n = 0;
      onStdinGone(e, () => { n++; });
      e.emit(ev);
      expect(n, ev).toBe(1);
    }
  });

  it('the SDK is not statically reachable from dist/cli.js (hot paths never load it)', () => {
    const dist = dirname(CLI);
    const seen = new Set<string>();
    const walk = (file: string): void => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(file, 'utf8');
      expect(src).not.toContain('@modelcontextprotocol');
      // static imports only: `import ... from "./x.js"` / `import "./x.js"` (dynamic import( ... ) is not matched)
      for (const m of src.matchAll(/^\s*(?:import|export)\b[^'"(]*?['"](\.\/[^'"]+)['"]/gm)) walk(join(dist, m[1]!));
    };
    walk(CLI);
    expect(seen.size).toBeGreaterThan(1);
  });
});
