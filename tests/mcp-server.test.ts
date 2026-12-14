import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { openLedger, type Ledger } from '../src/core/ledger.js';
import { createMcpServer } from '../src/mcp/server.js';
import { seedPlan, tmpDb } from './helpers.js';

const NOW = 1_700_006_400 + 43_200;
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

async function connect(deps: Parameters<typeof createMcpServer>[0]): Promise<Client> {
  const server = createMcpServer(deps);
  const client = new Client({ name: 't', version: '0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  closers.push(() => client.close());
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe('createMcpServer handlers', () => {
  it('opens and closes one ledger per call, including when the report throws, and passes errors to onError', async () => {
    const db = tmpDb();
    closers.push(db.cleanup);
    let opened = 0;
    let closed = 0;
    const errors: string[] = [];
    let failConfig = false;
    const client = await connect({
      openLedger: () => {
        opened++;
        const l: Ledger = openLedger(db.path);
        return { ...l, close: () => { closed++; l.close(); } };
      },
      config: () => { if (failConfig) throw new Error('boom'); return DEFAULT_CONFIG; },
      now: () => NOW,
      onError: (e, ctx) => errors.push(`${ctx}:${(e as Error).message}`),
    });
    await client.callTool({ name: 'get_remaining_budget', arguments: {} });
    failConfig = true;
    const bad = await client.callTool({ name: 'get_forecast', arguments: {} });
    expect(bad.isError).toBe(true);
    expect(JSON.stringify(bad.content)).not.toContain('boom');
    expect(errors).toEqual(['mcp:get_forecast:boom']);
    expect([opened, closed]).toEqual([2, 2]);
  });

  it('a throwing onError still yields a tool error result (never a crash)', async () => {
    const client = await connect({
      openLedger: () => { throw new Error('no db'); },
      config: () => DEFAULT_CONFIG,
      now: () => NOW,
      onError: () => { throw new Error('logger down'); },
    });
    const bad = await client.callTool({ name: 'get_remaining_budget', arguments: {} });
    expect(bad.isError).toBe(true);
    expect((await client.callTool({ name: 'get_remaining_budget', arguments: { agent: 'nope' } })).isError).toBe(true);
  });

  it('passes agent and session_id through, and treats an empty session_id as absent', async () => {
    const db = tmpDb();
    closers.push(db.cleanup);
    const l = openLedger(db.path);
    seedPlan(l, NOW - 60, { five: [42, NOW + 7200] }, 'opencode');
    l.close();
    const client = await connect({ openLedger: () => openLedger(db.path), config: () => DEFAULT_CONFIG, now: () => NOW });
    const r = await client.callTool({ name: 'get_remaining_budget', arguments: { agent: 'opencode', session_id: '' } });
    expect((r.structuredContent as { agents: Array<{ agent: string }> }).agents.map((a) => a.agent)).toEqual(['opencode']);
    const none = await client.callTool({ name: 'get_remaining_budget', arguments: { agent: 'claude-code' } });
    expect((none.structuredContent as { agents: unknown[] }).agents).toEqual([]);
  });

  it('protocol errors reach onError (-> errors.log), and a throwing onError cannot crash the server', async () => {
    const seen: string[] = [];
    const server = createMcpServer({
      openLedger: () => { throw new Error('unused'); }, config: () => DEFAULT_CONFIG, now: () => NOW,
      onError: (e, ctx) => { seen.push(`${ctx}:${(e as Error).message}`); },
    });
    server.server.onerror!(new Error('bad frame'));
    expect(seen).toEqual(['mcp:protocol:bad frame']);
    const loud = createMcpServer({
      openLedger: () => { throw new Error('unused'); }, config: () => DEFAULT_CONFIG, now: () => NOW,
      onError: () => { throw new Error('logger down'); },
    });
    expect(() => loud.server.onerror!(new Error('x'))).not.toThrow();
  });
});
