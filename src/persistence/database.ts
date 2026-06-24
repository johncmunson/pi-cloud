import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

import { EnvVarCipher } from '../secrets/index.js';
import { ensureDataDirectorySync } from './data-dir.js';
import { applyMigrations } from './migrations.js';
import { reconcileRunsAfterControlPlaneRestart } from './reconciliation.js';
import { createRepositories, type PersistenceRepositories } from './repositories.js';

export const SQLITE_DATABASE_FILE = 'pi-cloud.sqlite';
export const DEFAULT_SQLITE_BUSY_TIMEOUT_MS = 5_000;

export interface InitializePersistenceOptions {
  readonly dataDir: string;
  readonly encryptionKey: string;
  readonly busyTimeoutMs?: number;
  readonly reconcileActiveRuns?: boolean;
}

export interface InitializedPersistence {
  readonly db: DatabaseSync;
  readonly databasePath: string;
  readonly repositories: PersistenceRepositories;
  readonly appliedMigrations: readonly string[];
  readonly restartedRunsMarkedErrored: number;
  close(): void;
}

export function sqliteDatabasePath(dataDir: string): string {
  return path.join(dataDir, SQLITE_DATABASE_FILE);
}

export function openSqliteDatabase(dataDir: string, busyTimeoutMs = DEFAULT_SQLITE_BUSY_TIMEOUT_MS): DatabaseSync {
  ensureDataDirectorySync(dataDir);

  const db = new DatabaseSync(sqliteDatabasePath(dataDir));
  configureSqliteConnection(db, busyTimeoutMs);

  return db;
}

export function initializePersistence(options: InitializePersistenceOptions): InitializedPersistence {
  const db = openSqliteDatabase(options.dataDir, options.busyTimeoutMs);

  try {
    const appliedMigrations = applyMigrations(db);
    const cipher = new EnvVarCipher(options.encryptionKey);
    const repositories = createRepositories(db, options.dataDir, cipher);
    const restartedRunsMarkedErrored = options.reconcileActiveRuns === false
      ? 0
      : reconcileRunsAfterControlPlaneRestart(repositories).runsMarkedErrored;

    return {
      db,
      databasePath: sqliteDatabasePath(options.dataDir),
      repositories,
      appliedMigrations,
      restartedRunsMarkedErrored,
      close: () => {
        db.close();
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function configureSqliteConnection(db: DatabaseSync, busyTimeoutMs = DEFAULT_SQLITE_BUSY_TIMEOUT_MS): void {
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new Error(`SQLite busy timeout must be a non-negative safe integer: ${busyTimeoutMs}`);
  }

  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
}
