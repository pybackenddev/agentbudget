export type Agent = 'claude-code' | 'opencode';
export type Kind = 'plan-window' | 'session-cost';

export interface NewSnapshot {
  ts: number;
  agent: Agent;
  kind: Kind;
  sessionId: string | null;
  model: string | null;
  costUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  fiveHourPct: number | null;
  fiveHourResetsAt: number | null;
  sevenDayPct: number | null;
  sevenDayResetsAt: number | null;
}

export interface Snapshot extends NewSnapshot {
  id: number;
}

/** ts = epoch seconds. */
export interface Point {
  ts: number;
  value: number;
}
