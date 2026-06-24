import type { DatabaseSync } from 'node:sqlite';

import { assertValidEnvVarName, type EncryptedEnvVarValue, type EnvVarCipher } from '../secrets/index.js';
import { ensureAgentDataDirectorySync } from './data-dir.js';
import { generateAgentId, generateRunId, isPiCloudId } from './ids.js';
import { RUN_STATUSES, STREAM_EVENT_NAMES, type RunStatus, type StreamEventName } from './schema.js';

export type JsonObject = Record<string, unknown>;

export interface WorkerResourceLimits extends JsonObject {
  readonly cpus?: number;
  readonly memoryBytes?: number;
  readonly pids?: number;
  readonly runTimeoutSeconds?: number;
  readonly containerIdleTtlSeconds?: number;
}

export interface AgentRecord {
  readonly id: string;
  readonly name?: string;
  readonly repoUrl: string;
  readonly startingRef?: string;
  readonly resolvedStartingRef?: string;
  readonly branchName?: string;
  readonly branchIsExplicit: boolean;
  readonly baseCommit?: string;
  readonly model: string;
  readonly setupCommand?: string;
  readonly workerImage: string;
  readonly resourceLimits: JsonObject;
  readonly activeSessionPath?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateAgentInput {
  readonly id?: string;
  readonly name?: string;
  readonly repoUrl: string;
  readonly startingRef?: string;
  readonly resolvedStartingRef?: string;
  readonly branchName?: string;
  readonly branchIsExplicit?: boolean;
  readonly baseCommit?: string;
  readonly model: string;
  readonly setupCommand?: string;
  readonly workerImage: string;
  readonly resourceLimits?: JsonObject;
  readonly activeSessionPath?: string;
}

export interface UpdateAgentGitMetadataInput {
  readonly resolvedStartingRef?: string;
  readonly branchName?: string;
  readonly branchIsExplicit?: boolean;
  readonly baseCommit?: string;
}

export interface UpdateAgentSessionInput {
  readonly activeSessionPath?: string;
}

export interface AgentRepository {
  create(input: CreateAgentInput): AgentRecord;
  getById(agentId: string): AgentRecord | undefined;
  list(): readonly AgentRecord[];
  updateGitMetadata(agentId: string, input: UpdateAgentGitMetadataInput): AgentRecord | undefined;
  updateActiveSessionPath(agentId: string, input: UpdateAgentSessionInput): AgentRecord | undefined;
  delete(agentId: string): boolean;
}

export interface RunRecord {
  readonly id: string;
  readonly agentId: string;
  readonly promptText: string;
  readonly status: RunStatus;
  readonly statusReason?: string;
  readonly error?: unknown;
  readonly result?: unknown;
  readonly finalAssistantText?: string;
  readonly branchMetadata?: unknown;
  readonly finalization?: unknown;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreateRunInput {
  readonly id?: string;
  readonly agentId: string;
  readonly promptText: string;
  readonly status?: RunStatus;
  readonly statusReason?: string;
}

export interface UpdateRunStatusInput {
  readonly status: RunStatus;
  readonly statusReason?: string;
  readonly error?: unknown;
  readonly result?: unknown;
  readonly finalAssistantText?: string;
  readonly branchMetadata?: unknown;
  readonly finalization?: unknown;
  readonly startedAt?: string;
  readonly finishedAt?: string;
}

export interface RunRepository {
  create(input: CreateRunInput): RunRecord;
  getById(runId: string): RunRecord | undefined;
  listForAgent(agentId: string): readonly RunRecord[];
  listActive(): readonly RunRecord[];
  getActiveForAgent(agentId: string): RunRecord | undefined;
  updateStatus(runId: string, input: UpdateRunStatusInput): RunRecord | undefined;
  markActiveAsErrored(reason: string, error?: unknown): number;
}

export interface RunEventRecord {
  readonly runId: string;
  readonly sequence: number;
  readonly eventName: StreamEventName;
  readonly data: unknown;
  readonly createdAt: string;
}

export interface AppendRunEventInput {
  readonly runId: string;
  readonly eventName: StreamEventName;
  readonly data: unknown;
}

export interface RunEventRepository {
  append(input: AppendRunEventInput): RunEventRecord;
  listForRun(runId: string, afterSequence?: number): readonly RunEventRecord[];
}

export type RawPiEventSource = 'stdout' | 'stderr' | 'lifecycle' | 'rpc';

export interface RawPiEventRecord {
  readonly id: number;
  readonly runId: string;
  readonly source: RawPiEventSource;
  readonly event: unknown;
  readonly createdAt: string;
}

export interface AppendRawPiEventInput {
  readonly runId: string;
  readonly source: RawPiEventSource;
  readonly event: unknown;
}

export interface RawPiEventRepository {
  append(input: AppendRawPiEventInput): RawPiEventRecord;
  listForRun(runId: string): readonly RawPiEventRecord[];
}

export interface EnvVarReadModel {
  readonly agentId: string;
  readonly name: string;
  readonly algorithm: string;
  readonly keyVersion: number;
  readonly createdAt: string;
}

export interface EnvVarRepository {
  createMany(agentId: string, values: Readonly<Record<string, string>>): readonly EnvVarReadModel[];
  listForAgent(agentId: string): readonly EnvVarReadModel[];
  decryptForAgent(agentId: string): Readonly<Record<string, string>>;
  deleteForAgent(agentId: string): number;
}

export interface WorkerContainerRecord {
  readonly agentId: string;
  readonly dockerContainerId: string;
  readonly image: string;
  readonly state: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastSeenAt?: string;
  readonly idleSince?: string;
  readonly probe?: unknown;
}

export interface UpsertWorkerContainerInput {
  readonly agentId: string;
  readonly dockerContainerId: string;
  readonly image: string;
  readonly state: string;
  readonly lastSeenAt?: string;
  readonly idleSince?: string;
  readonly probe?: unknown;
}

export interface WorkerContainerRepository {
  upsert(input: UpsertWorkerContainerInput): WorkerContainerRecord;
  getForAgent(agentId: string): WorkerContainerRecord | undefined;
  list(): readonly WorkerContainerRecord[];
  deleteForAgent(agentId: string): boolean;
}

export interface PersistenceRepositories {
  readonly agents: AgentRepository;
  readonly runs: RunRepository;
  readonly runEvents: RunEventRepository;
  readonly rawPiEvents: RawPiEventRepository;
  readonly envVars: EnvVarRepository;
  readonly workerContainers: WorkerContainerRepository;
}

type Clock = () => Date;

interface AgentRow {
  readonly id: string;
  readonly name: string | null;
  readonly repo_url: string;
  readonly starting_ref: string | null;
  readonly resolved_starting_ref: string | null;
  readonly branch_name: string | null;
  readonly branch_is_explicit: number;
  readonly base_commit: string | null;
  readonly model: string;
  readonly setup_command: string | null;
  readonly worker_image: string;
  readonly resource_limits_json: string;
  readonly active_session_path: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RunRow {
  readonly id: string;
  readonly agent_id: string;
  readonly prompt_text: string;
  readonly status: string;
  readonly status_reason: string | null;
  readonly error_json: string | null;
  readonly result_json: string | null;
  readonly final_assistant_text: string | null;
  readonly branch_metadata_json: string | null;
  readonly finalization_json: string | null;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface RunEventRow {
  readonly run_id: string;
  readonly sequence: number;
  readonly event_name: string;
  readonly data_json: string;
  readonly created_at: string;
}

interface RawPiEventRow {
  readonly id: number;
  readonly run_id: string;
  readonly source: string;
  readonly event_json: string;
  readonly created_at: string;
}

interface EnvVarRow {
  readonly agent_id: string;
  readonly name: string;
  readonly algorithm: string;
  readonly key_version: number;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly auth_tag: string;
  readonly created_at: string;
}

interface WorkerContainerRow {
  readonly agent_id: string;
  readonly docker_container_id: string;
  readonly image: string;
  readonly state: string;
  readonly created_at: string;
  readonly updated_at: string;
  readonly last_seen_at: string | null;
  readonly idle_since: string | null;
  readonly probe_json: string | null;
}

interface NextSequenceRow {
  readonly next_sequence: number;
}

interface LastInsertRow {
  readonly id: number;
}

export function createRepositories(db: DatabaseSync, dataDir: string, cipher: EnvVarCipher, now: Clock = createMonotonicClock()): PersistenceRepositories {
  return {
    agents: new SqliteAgentRepository(db, dataDir, now),
    runs: new SqliteRunRepository(db, now),
    runEvents: new SqliteRunEventRepository(db, now),
    rawPiEvents: new SqliteRawPiEventRepository(db, now),
    envVars: new SqliteEnvVarRepository(db, cipher, now),
    workerContainers: new SqliteWorkerContainerRepository(db, now),
  };
}

class SqliteAgentRepository implements AgentRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly dataDir: string,
    private readonly now: Clock,
  ) {}

  create(input: CreateAgentInput): AgentRecord {
    const id = input.id ?? generateAgentId();
    if (!isPiCloudId(id, 'agent')) {
      throw new Error(`Invalid Agent ID: ${id}`);
    }

    ensureAgentDataDirectorySync(this.dataDir, id);

    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO agents (
          id,
          name,
          repo_url,
          starting_ref,
          resolved_starting_ref,
          branch_name,
          branch_is_explicit,
          base_commit,
          model,
          setup_command,
          worker_image,
          resource_limits_json,
          active_session_path,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        nullable(input.name),
        input.repoUrl,
        nullable(input.startingRef),
        nullable(input.resolvedStartingRef),
        nullable(input.branchName),
        input.branchIsExplicit === true ? 1 : 0,
        nullable(input.baseCommit),
        input.model,
        nullable(input.setupCommand),
        input.workerImage,
        JSON.stringify(input.resourceLimits ?? {}),
        nullable(input.activeSessionPath),
        timestamp,
        timestamp,
      );

    const agent = this.getById(id);
    if (agent === undefined) {
      throw new Error(`Agent was not persisted: ${id}`);
    }

    return agent;
  }

  getById(agentId: string): AgentRecord | undefined {
    const row = this.db.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as AgentRow | undefined;
    return row === undefined ? undefined : mapAgent(row);
  }

  list(): readonly AgentRecord[] {
    return (this.db.prepare('SELECT * FROM agents ORDER BY created_at DESC, id DESC').all() as unknown as AgentRow[]).map(
      mapAgent,
    );
  }

  updateGitMetadata(agentId: string, input: UpdateAgentGitMetadataInput): AgentRecord | undefined {
    const existing = this.getById(agentId);
    if (existing === undefined) {
      return undefined;
    }

    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE agents SET
          resolved_starting_ref = ?,
          branch_name = ?,
          branch_is_explicit = ?,
          base_commit = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        nullable(input.resolvedStartingRef ?? existing.resolvedStartingRef),
        nullable(input.branchName ?? existing.branchName),
        (input.branchIsExplicit ?? existing.branchIsExplicit) ? 1 : 0,
        nullable(input.baseCommit ?? existing.baseCommit),
        timestamp,
        agentId,
      );

    return this.getById(agentId);
  }

  updateActiveSessionPath(agentId: string, input: UpdateAgentSessionInput): AgentRecord | undefined {
    const existing = this.getById(agentId);
    if (existing === undefined) {
      return undefined;
    }

    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE agents SET
          active_session_path = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(nullable(input.activeSessionPath), timestamp, agentId);

    return this.getById(agentId);
  }

  delete(agentId: string): boolean {
    const result = this.db.prepare('DELETE FROM agents WHERE id = ?').run(agentId);
    return numberOfChanges(result.changes) > 0;
  }
}

class SqliteRunRepository implements RunRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: Clock,
  ) {}

  create(input: CreateRunInput): RunRecord {
    const id = input.id ?? generateRunId();
    if (!isPiCloudId(id, 'run')) {
      throw new Error(`Invalid Run ID: ${id}`);
    }

    const status = input.status ?? 'CREATING';
    assertRunStatus(status);

    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (
          id,
          agent_id,
          prompt_text,
          status,
          status_reason,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.agentId, input.promptText, status, nullable(input.statusReason), timestamp, timestamp);

    const run = this.getById(id);
    if (run === undefined) {
      throw new Error(`Run was not persisted: ${id}`);
    }

    return run;
  }

  getById(runId: string): RunRecord | undefined {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunRow | undefined;
    return row === undefined ? undefined : mapRun(row);
  }

  listForAgent(agentId: string): readonly RunRecord[] {
    return (this.db.prepare('SELECT * FROM runs WHERE agent_id = ? ORDER BY created_at DESC, id DESC').all(agentId) as unknown as RunRow[]).map(
      mapRun,
    );
  }

  listActive(): readonly RunRecord[] {
    return (this.db
      .prepare("SELECT * FROM runs WHERE status IN ('CREATING', 'RUNNING') ORDER BY created_at ASC, id ASC")
      .all() as unknown as RunRow[]).map(mapRun);
  }

  getActiveForAgent(agentId: string): RunRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE agent_id = ? AND status IN ('CREATING', 'RUNNING') ORDER BY created_at DESC LIMIT 1")
      .get(agentId) as RunRow | undefined;
    return row === undefined ? undefined : mapRun(row);
  }

  updateStatus(runId: string, input: UpdateRunStatusInput): RunRecord | undefined {
    assertRunStatus(input.status);

    const existing = this.getById(runId);
    if (existing === undefined) {
      return undefined;
    }

    const timestamp = this.now().toISOString();
    this.db
      .prepare(
        `UPDATE runs SET
          status = ?,
          status_reason = ?,
          error_json = ?,
          result_json = ?,
          final_assistant_text = ?,
          branch_metadata_json = ?,
          finalization_json = ?,
          started_at = ?,
          finished_at = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        input.status,
        nullable(input.statusReason ?? existing.statusReason),
        jsonOrExisting(input.error, existing.error),
        jsonOrExisting(input.result, existing.result),
        nullable(input.finalAssistantText ?? existing.finalAssistantText),
        jsonOrExisting(input.branchMetadata, existing.branchMetadata),
        jsonOrExisting(input.finalization, existing.finalization),
        nullable(input.startedAt ?? existing.startedAt),
        nullable(input.finishedAt ?? existing.finishedAt),
        timestamp,
        runId,
      );

    return this.getById(runId);
  }

  markActiveAsErrored(reason: string, error?: unknown): number {
    const timestamp = this.now().toISOString();
    const errorPayload = error ?? {
      code: reason,
      message: 'Run was active when the control plane restarted',
      phase: 'control_plane',
      retryable: true,
    };
    const resultPayload = {
      status: 'ERROR',
      statusReason: reason,
      error: errorPayload,
    };

    const result = this.db
      .prepare(
        `UPDATE runs SET
          status = 'ERROR',
          status_reason = ?,
          error_json = ?,
          result_json = ?,
          finished_at = COALESCE(finished_at, ?),
          updated_at = ?
        WHERE status IN ('CREATING', 'RUNNING')`,
      )
      .run(reason, JSON.stringify(errorPayload), JSON.stringify(resultPayload), timestamp, timestamp);

    return numberOfChanges(result.changes);
  }
}

class SqliteRunEventRepository implements RunEventRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: Clock,
  ) {}

  append(input: AppendRunEventInput): RunEventRecord {
    assertStreamEventName(input.eventName);

    return transaction(this.db, () => {
      const next = this.db.prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS next_sequence FROM run_events WHERE run_id = ?').get(
        input.runId,
      ) as unknown as NextSequenceRow;
      const createdAt = this.now().toISOString();

      this.db
        .prepare('INSERT INTO run_events (run_id, sequence, event_name, data_json, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(input.runId, next.next_sequence, input.eventName, JSON.stringify(input.data), createdAt);

      return {
        runId: input.runId,
        sequence: next.next_sequence,
        eventName: input.eventName,
        data: input.data,
        createdAt,
      };
    });
  }

  listForRun(runId: string, afterSequence = 0): readonly RunEventRecord[] {
    return (this.db
      .prepare('SELECT * FROM run_events WHERE run_id = ? AND sequence > ? ORDER BY sequence ASC')
      .all(runId, afterSequence) as unknown as RunEventRow[]).map(mapRunEvent);
  }
}

class SqliteRawPiEventRepository implements RawPiEventRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: Clock,
  ) {}

  append(input: AppendRawPiEventInput): RawPiEventRecord {
    const createdAt = this.now().toISOString();
    this.db
      .prepare('INSERT INTO raw_pi_events (run_id, source, event_json, created_at) VALUES (?, ?, ?, ?)')
      .run(input.runId, input.source, JSON.stringify(input.event), createdAt);

    const row = this.db.prepare('SELECT last_insert_rowid() AS id').get() as unknown as LastInsertRow;
    return {
      id: row.id,
      runId: input.runId,
      source: input.source,
      event: input.event,
      createdAt,
    };
  }

  listForRun(runId: string): readonly RawPiEventRecord[] {
    return (this.db.prepare('SELECT * FROM raw_pi_events WHERE run_id = ? ORDER BY id ASC').all(runId) as unknown as RawPiEventRow[]).map(
      mapRawPiEvent,
    );
  }
}

class SqliteEnvVarRepository implements EnvVarRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly cipher: EnvVarCipher,
    private readonly now: Clock,
  ) {}

  createMany(agentId: string, values: Readonly<Record<string, string>>): readonly EnvVarReadModel[] {
    const entries = Object.entries(values);
    for (const [name] of entries) {
      assertValidEnvVarName(name);
    }

    transaction(this.db, () => {
      const createdAt = this.now().toISOString();
      for (const [name, plaintext] of entries) {
        const encrypted = this.cipher.encrypt(plaintext, { agentId, name });
        this.db
          .prepare(
            `INSERT INTO env_vars (
              agent_id,
              name,
              algorithm,
              key_version,
              nonce,
              ciphertext,
              auth_tag,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(agentId, name, encrypted.algorithm, encrypted.keyVersion, encrypted.nonce, encrypted.ciphertext, encrypted.authTag, createdAt);
      }
    });

    return this.listForAgent(agentId);
  }

  listForAgent(agentId: string): readonly EnvVarReadModel[] {
    return (this.db
      .prepare('SELECT agent_id, name, algorithm, key_version, created_at FROM env_vars WHERE agent_id = ? ORDER BY name ASC')
      .all(agentId) as unknown as EnvVarReadModelRow[]).map(mapEnvVarReadModel);
  }

  decryptForAgent(agentId: string): Readonly<Record<string, string>> {
    const rows = this.db.prepare('SELECT * FROM env_vars WHERE agent_id = ? ORDER BY name ASC').all(agentId) as unknown as EnvVarRow[];
    const decrypted: Record<string, string> = {};

    for (const row of rows) {
      if (row.algorithm !== 'aes-256-gcm' || row.key_version !== 1) {
        throw new Error(`Unsupported encrypted env var format for ${row.name}`);
      }

      const encrypted: EncryptedEnvVarValue = {
        algorithm: row.algorithm,
        keyVersion: row.key_version,
        nonce: row.nonce,
        ciphertext: row.ciphertext,
        authTag: row.auth_tag,
      };
      decrypted[row.name] = this.cipher.decrypt(encrypted, { agentId, name: row.name });
    }

    return decrypted;
  }

  deleteForAgent(agentId: string): number {
    const result = this.db.prepare('DELETE FROM env_vars WHERE agent_id = ?').run(agentId);
    return numberOfChanges(result.changes);
  }
}

interface EnvVarReadModelRow {
  readonly agent_id: string;
  readonly name: string;
  readonly algorithm: string;
  readonly key_version: number;
  readonly created_at: string;
}

class SqliteWorkerContainerRepository implements WorkerContainerRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly now: Clock,
  ) {}

  upsert(input: UpsertWorkerContainerInput): WorkerContainerRecord {
    const existing = this.getForAgent(input.agentId);
    const createdAt = existing?.createdAt ?? this.now().toISOString();
    const updatedAt = this.now().toISOString();

    this.db
      .prepare(
        `INSERT INTO worker_containers (
          agent_id,
          docker_container_id,
          image,
          state,
          created_at,
          updated_at,
          last_seen_at,
          idle_since,
          probe_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(agent_id) DO UPDATE SET
          docker_container_id = excluded.docker_container_id,
          image = excluded.image,
          state = excluded.state,
          updated_at = excluded.updated_at,
          last_seen_at = excluded.last_seen_at,
          idle_since = excluded.idle_since,
          probe_json = excluded.probe_json`,
      )
      .run(
        input.agentId,
        input.dockerContainerId,
        input.image,
        input.state,
        createdAt,
        updatedAt,
        nullable(input.lastSeenAt),
        nullable(input.idleSince),
        jsonOrNull(input.probe),
      );

    const container = this.getForAgent(input.agentId);
    if (container === undefined) {
      throw new Error(`Worker container was not persisted for Agent: ${input.agentId}`);
    }

    return container;
  }

  getForAgent(agentId: string): WorkerContainerRecord | undefined {
    const row = this.db.prepare('SELECT * FROM worker_containers WHERE agent_id = ?').get(agentId) as WorkerContainerRow | undefined;
    return row === undefined ? undefined : mapWorkerContainer(row);
  }

  list(): readonly WorkerContainerRecord[] {
    return (this.db.prepare('SELECT * FROM worker_containers ORDER BY updated_at DESC, agent_id DESC').all() as unknown as WorkerContainerRow[]).map(
      mapWorkerContainer,
    );
  }

  deleteForAgent(agentId: string): boolean {
    const result = this.db.prepare('DELETE FROM worker_containers WHERE agent_id = ?').run(agentId);
    return numberOfChanges(result.changes) > 0;
  }
}

function mapAgent(row: AgentRow): AgentRecord {
  return {
    id: row.id,
    name: optional(row.name),
    repoUrl: row.repo_url,
    startingRef: optional(row.starting_ref),
    resolvedStartingRef: optional(row.resolved_starting_ref),
    branchName: optional(row.branch_name),
    branchIsExplicit: row.branch_is_explicit === 1,
    baseCommit: optional(row.base_commit),
    model: row.model,
    setupCommand: optional(row.setup_command),
    workerImage: row.worker_image,
    resourceLimits: parseJsonObject(row.resource_limits_json, 'agents.resource_limits_json'),
    activeSessionPath: optional(row.active_session_path),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRun(row: RunRow): RunRecord {
  assertRunStatus(row.status);

  return {
    id: row.id,
    agentId: row.agent_id,
    promptText: row.prompt_text,
    status: row.status,
    statusReason: optional(row.status_reason),
    error: parseOptionalJson(row.error_json, 'runs.error_json'),
    result: parseOptionalJson(row.result_json, 'runs.result_json'),
    finalAssistantText: optional(row.final_assistant_text),
    branchMetadata: parseOptionalJson(row.branch_metadata_json, 'runs.branch_metadata_json'),
    finalization: parseOptionalJson(row.finalization_json, 'runs.finalization_json'),
    startedAt: optional(row.started_at),
    finishedAt: optional(row.finished_at),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRunEvent(row: RunEventRow): RunEventRecord {
  assertStreamEventName(row.event_name);

  return {
    runId: row.run_id,
    sequence: row.sequence,
    eventName: row.event_name,
    data: parseJson(row.data_json, 'run_events.data_json'),
    createdAt: row.created_at,
  };
}

function mapRawPiEvent(row: RawPiEventRow): RawPiEventRecord {
  if (!['stdout', 'stderr', 'lifecycle', 'rpc'].includes(row.source)) {
    throw new Error(`Invalid raw Pi event source in database: ${row.source}`);
  }

  return {
    id: row.id,
    runId: row.run_id,
    source: row.source as RawPiEventSource,
    event: parseJson(row.event_json, 'raw_pi_events.event_json'),
    createdAt: row.created_at,
  };
}

function mapEnvVarReadModel(row: EnvVarReadModelRow): EnvVarReadModel {
  return {
    agentId: row.agent_id,
    name: row.name,
    algorithm: row.algorithm,
    keyVersion: row.key_version,
    createdAt: row.created_at,
  };
}

function mapWorkerContainer(row: WorkerContainerRow): WorkerContainerRecord {
  return {
    agentId: row.agent_id,
    dockerContainerId: row.docker_container_id,
    image: row.image,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastSeenAt: optional(row.last_seen_at),
    idleSince: optional(row.idle_since),
    probe: parseOptionalJson(row.probe_json, 'worker_containers.probe_json'),
  };
}

function nullable(value: string | undefined): string | null {
  return value ?? null;
}

function optional(value: string | null): string | undefined {
  return value === null ? undefined : value;
}

function jsonOrExisting(value: unknown | undefined, existing: unknown | undefined): string | null {
  if (value !== undefined) {
    return JSON.stringify(value);
  }

  return existing === undefined ? null : JSON.stringify(existing);
}

function jsonOrNull(value: unknown | undefined): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function parseOptionalJson(value: string | null, fieldName: string): unknown | undefined {
  return value === null ? undefined : parseJson(value, fieldName);
}

function parseJsonObject(value: string, fieldName: string): JsonObject {
  const parsed = parseJson(value, fieldName);
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as JsonObject;
  }

  throw new Error(`Expected JSON object in ${fieldName}`);
}

function parseJson(value: string, fieldName: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch (error) {
    throw new Error(`Invalid JSON in ${fieldName}: ${(error as Error).message}`);
  }
}

function assertRunStatus(status: string): asserts status is RunStatus {
  if (!(RUN_STATUSES as readonly string[]).includes(status)) {
    throw new Error(`Invalid Run status: ${status}`);
  }
}

function assertStreamEventName(eventName: string): asserts eventName is StreamEventName {
  if (!(STREAM_EVENT_NAMES as readonly string[]).includes(eventName)) {
    throw new Error(`Invalid stream event name: ${eventName}`);
  }
}

function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function createMonotonicClock(): Clock {
  let lastTimestampMs = 0;

  return () => {
    const timestampMs = Math.max(Date.now(), lastTimestampMs + 1);
    lastTimestampMs = timestampMs;
    return new Date(timestampMs);
  };
}

function numberOfChanges(value: number | bigint): number {
  if (typeof value === 'bigint') {
    return Number(value);
  }

  return value;
}
