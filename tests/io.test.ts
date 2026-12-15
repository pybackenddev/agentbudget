import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { readStream } from '../src/io.js';

describe('readStream', () => {
  it('collects utf8 chunks until end', async () => {
    const s = new PassThrough();
    const p = readStream(s, 1000);
    s.write('{"a":');
    s.write('"é"}');
    s.end();
    expect(await p).toBe('{"a":"é"}');
  });

  it('rejects when the stream never ends within the timeout, and destroys the stream', async () => {
    const s = new PassThrough();
    s.write('{"partial"');
    const t0 = Date.now();
    await expect(readStream(s, 50)).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(s.destroyed).toBe(true);
  });

  it('rejects on stream error', async () => {
    const s = new PassThrough();
    const p = readStream(s, 1000);
    s.destroy(new Error('boom'));
    await expect(p).rejects.toThrow('boom');
  });
});
