import type { DatabaseSync } from 'node:sqlite';

export interface Migration {
  readonly id: string;
  readonly statements: readonly string[];
}

export const MIGRATIONS: readonly Migration[] = [
  {
    id: '0001_initial_persistence',
    statements: [
      `CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY,
        name TEXT,
        repo_url TEXT NOT NULL,
        starting_ref TEXT,
        resolved_starting_ref TEXT,
        branch_name TEXT,
        branch_is_explicit INTEGER NOT NULL DEFAULT 0 CHECK (branch_is_explicit IN (0, 1)),
        base_commit TEXT,
        model TEXT NOT NULL,
        setup_command TEXT,
        worker_image TEXT NOT NULL,
        resource_limits_json TEXT NOT NULL DEFAULT '{}',
        active_session_path TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        prompt_text TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('CREATING', 'RUNNING', 'FINISHED', 'ERROR', 'CANCELLED')),
        status_reason TEXT,
        error_json TEXT,
        result_json TEXT,
        final_assistant_text TEXT,
        branch_metadata_json TEXT,
        finalization_json TEXT,
        started_at TEXT,
        finished_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS runs_agent_created_idx ON runs(agent_id, created_at DESC)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS runs_one_active_per_agent_idx
        ON runs(agent_id)
        WHERE status IN ('CREATING', 'RUNNING')`,
      `CREATE TABLE IF NOT EXISTS run_events (
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL CHECK (sequence >= 1),
        event_name TEXT NOT NULL CHECK (event_name IN ('status', 'assistant', 'thinking', 'tool_call', 'result', 'error', 'done')),
        data_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (run_id, sequence)
      )`,
      `CREATE INDEX IF NOT EXISTS run_events_run_sequence_idx ON run_events(run_id, sequence)`,
      `CREATE TABLE IF NOT EXISTS raw_pi_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        source TEXT NOT NULL CHECK (source IN ('stdout', 'stderr', 'lifecycle', 'rpc')),
        event_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS raw_pi_events_run_created_idx ON raw_pi_events(run_id, created_at)`,
      `CREATE TABLE IF NOT EXISTS env_vars (
        agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        algorithm TEXT NOT NULL DEFAULT 'aes-256-gcm',
        key_version INTEGER NOT NULL DEFAULT 1,
        nonce TEXT NOT NULL,
        ciphertext TEXT NOT NULL,
        auth_tag TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (agent_id, name)
      )`,
      `CREATE TABLE IF NOT EXISTS worker_containers (
        agent_id TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
        docker_container_id TEXT NOT NULL UNIQUE,
        image TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_seen_at TEXT,
        idle_since TEXT,
        probe_json TEXT
      )`,
    ],
  },
];

export function applyMigrations(db: DatabaseSync, now: () => Date = () => new Date()): readonly string[] {
  db.exec(`CREATE TABLE IF NOT EXISTS pi_cloud_migrations (
    id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL
  )`);

  const applied: string[] = [];

  for (const migration of MIGRATIONS) {
    const existing = db.prepare('SELECT id FROM pi_cloud_migrations WHERE id = ?').get(migration.id);
    if (existing !== undefined) {
      continue;
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const statement of migration.statements) {
        db.exec(statement);
      }

      db.prepare('INSERT INTO pi_cloud_migrations (id, applied_at) VALUES (?, ?)').run(migration.id, now().toISOString());
      db.exec('COMMIT');
      applied.push(migration.id);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return applied;
}
