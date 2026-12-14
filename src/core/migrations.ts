import type { Db } from './sqlite.js';

export const MIGRATIONS: string[] = [
  `CREATE TABLE snapshots(
     id INTEGER PRIMARY KEY,
     ts INTEGER NOT NULL,
     agent TEXT NOT NULL CHECK(agent IN ('claude-code','opencode')),
     kind TEXT NOT NULL CHECK(kind IN ('plan-window','session-cost')),
     session_id TEXT,
     model TEXT,
     cost_usd REAL,
     input_tokens INTEGER,
     output_tokens INTEGER,
     five_hour_pct REAL,
     five_hour_resets_at INTEGER,
     seven_day_pct REAL,
     seven_day_resets_at INTEGER
   );
   CREATE INDEX idx_snapshots_agent_kind_ts ON snapshots(agent, kind, ts);
   CREATE INDEX idx_snapshots_session_ts ON snapshots(session_id, ts);`,
  // v2: per-session lookups (newest row / baseline of one session) without walking every row of the agent+kind.
  `CREATE INDEX IF NOT EXISTS idx_snapshots_agent_kind_session_ts ON snapshots(agent, kind, session_id, ts);`,
];

function userVersion(db: Db): number {
  return (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
}

/** Apply pending migrations. Each runs under BEGIN IMMEDIATE and re-checks the version after taking the lock. */
export function migrate(db: Db): void {
  for (let i = 0; i < MIGRATIONS.length; i++) {
    if (userVersion(db) > i) continue; // fast path, no lock
    db.exec('BEGIN IMMEDIATE');
    try {
      if (userVersion(db) <= i) {
        db.exec(MIGRATIONS[i]!);
        db.exec(`PRAGMA user_version = ${i + 1}`);
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw e;
    }
  }
}
