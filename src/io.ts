export interface Io {
  stdin(): Promise<string>;
  stdout(s: string): void;
  stderr(s: string): void;
  env: NodeJS.ProcessEnv;
}

/** A command returns its process exit code. */
export type CommandFn = (args: string[], io: Io) => Promise<number>;

export const STDIN_TIMEOUT_MS = 2000;

/** Read a stream to the end as utf8. Rejects (and destroys the stream) on error or after `timeoutMs`. */
export function readStream(stream: NodeJS.ReadableStream & { destroy?: (e?: Error) => unknown }, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const done = (fn: () => void): void => {
      clearTimeout(timer);
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
      fn();
    };
    const onData = (c: Buffer | string): void => { chunks.push(typeof c === 'string' ? Buffer.from(c) : c); };
    const onEnd = (): void => done(() => resolve(Buffer.concat(chunks).toString('utf8')));
    const onError = (e: Error): void => done(() => reject(e));
    const timer = setTimeout(() => {
      done(() => {
        stream.on('error', () => {}); // a late error from destroy() must not crash the process
        stream.destroy?.();
        reject(new Error(`stdin read timed out after ${timeoutMs} ms`));
      });
    }, timeoutMs);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

/** Io bound to the real process streams. */
export function realIo(): Io {
  return {
    env: process.env,
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
    async stdin(): Promise<string> {
      if (process.stdin.isTTY) return '';
      return readStream(process.stdin, STDIN_TIMEOUT_MS);
    },
  };
}
