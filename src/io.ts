export interface Io {
  stdin(): Promise<string>;
  stdout(s: string): void;
  stderr(s: string): void;
  env: NodeJS.ProcessEnv;
}

/** A command returns its process exit code. */
export type CommandFn = (args: string[], io: Io) => Promise<number>;

/** Io bound to the real process streams. */
export function realIo(): Io {
  return {
    env: process.env,
    stdout: (s) => void process.stdout.write(s),
    stderr: (s) => void process.stderr.write(s),
    async stdin(): Promise<string> {
      if (process.stdin.isTTY) return '';
      const chunks: Buffer[] = [];
      for await (const c of process.stdin) chunks.push(c as Buffer);
      return Buffer.concat(chunks).toString('utf8');
    },
  };
}
