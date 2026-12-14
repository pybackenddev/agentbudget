import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export interface Config {
  version: 1;
  onFailure: 'allow' | 'block';
  warnAtPercent: number;
  budgets: { sessionUsd?: number; dailyUsd?: number };
  hardCaps: { fiveHourPercent?: number; sevenDayPercent?: number; sessionUsd?: number; dailyUsd?: number };
}

export const DEFAULT_CONFIG: Config = { version: 1, onFailure: 'allow', warnAtPercent: 80, budgets: {}, hardCaps: {} };

const usd = z.number().positive().finite();
const percent = z.number().positive().max(100);

/** `.strict()` everywhere: a typo'd key is an error (and the hook then falls back to allow), never a silent ignore. */
const schema = z
  .object({
    version: z.literal(1),
    onFailure: z.enum(['allow', 'block']),
    warnAtPercent: z.number().min(1).max(100),
    budgets: z.object({ sessionUsd: usd.optional(), dailyUsd: usd.optional() }).strict(),
    hardCaps: z
      .object({
        fiveHourPercent: percent.optional(),
        sevenDayPercent: percent.optional(),
        sessionUsd: usd.optional(),
        dailyUsd: usd.optional(),
      })
      .strict(),
  })
  .partial()
  .strict();

function defaults(): Config {
  return structuredClone(DEFAULT_CONFIG);
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AGENT_BUDGET_CONFIG) return env.AGENT_BUDGET_CONFIG;
  const base = env.XDG_CONFIG_HOME ? env.XDG_CONFIG_HOME : join(env.HOME || homedir(), '.config');
  return join(base, 'agent-budget', 'config.json');
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

function describeIssue(i: z.core.$ZodIssue): string {
  const keys = i.code === 'unrecognized_keys' ? `: ${i.keys.join(', ')}` : '';
  return `${[...i.path, ''].join('.').replace(/\.$/, '') || '(root)'} ${i.message}${keys}`;
}

/**
 * Load the config. Never throws: a missing file is the defaults (error null); an unreadable, unparseable
 * or invalid file is the defaults (so no hard caps) plus a human-readable error.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): { config: Config; error: string | null } {
  const path = configPath(env);
  try {
    const text = readText(path);
    if (text === null) return { config: defaults(), error: null };
    const parsed = schema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      return { config: defaults(), error: `${path}: ${parsed.error.issues.map(describeIssue).join('; ')}` };
    }
    const d = parsed.data;
    const base = defaults();
    return {
      config: { ...base, ...d, budgets: { ...d.budgets }, hardCaps: { ...d.hardCaps } } as Config,
      error: null,
    };
  } catch (e) {
    return { config: defaults(), error: `${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
}
