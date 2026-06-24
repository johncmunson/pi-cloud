import { sql } from 'drizzle-orm';
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const RUN_STATUSES = ['CREATING', 'RUNNING', 'FINISHED', 'ERROR', 'CANCELLED'] as const;
export const ACTIVE_RUN_STATUSES = ['CREATING', 'RUNNING'] as const;
export const TERMINAL_RUN_STATUSES = ['FINISHED', 'ERROR', 'CANCELLED'] as const;
export const STREAM_EVENT_NAMES = ['status', 'assistant', 'thinking', 'tool_call', 'result', 'error', 'done'] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];
export type ActiveRunStatus = (typeof ACTIVE_RUN_STATUSES)[number];
export type TerminalRunStatus = (typeof TERMINAL_RUN_STATUSES)[number];
export type StreamEventName = (typeof STREAM_EVENT_NAMES)[number];

export const agents = sqliteTable('agents', {
  id: text('id').primaryKey(),
  name: text('name'),
  repoUrl: text('repo_url').notNull(),
  startingRef: text('starting_ref'),
  resolvedStartingRef: text('resolved_starting_ref'),
  branchName: text('branch_name'),
  branchIsExplicit: integer('branch_is_explicit', { mode: 'boolean' }).notNull().default(false),
  baseCommit: text('base_commit'),
  model: text('model').notNull(),
  setupCommand: text('setup_command'),
  workerImage: text('worker_image').notNull(),
  resourceLimitsJson: text('resource_limits_json').notNull().default('{}'),
  activeSessionPath: text('active_session_path'),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
});

export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    promptText: text('prompt_text').notNull(),
    status: text('status', { enum: RUN_STATUSES }).notNull(),
    statusReason: text('status_reason'),
    errorJson: text('error_json'),
    resultJson: text('result_json'),
    finalAssistantText: text('final_assistant_text'),
    branchMetadataJson: text('branch_metadata_json'),
    finalizationJson: text('finalization_json'),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('runs_agent_created_idx').on(table.agentId, table.createdAt),
    uniqueIndex('runs_one_active_per_agent_idx')
      .on(table.agentId)
      .where(sql`${table.status} in ('CREATING', 'RUNNING')`),
  ],
);

export const runEvents = sqliteTable(
  'run_events',
  {
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    sequence: integer('sequence').notNull(),
    eventName: text('event_name', { enum: STREAM_EVENT_NAMES }).notNull(),
    dataJson: text('data_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.sequence] }), index('run_events_run_sequence_idx').on(table.runId, table.sequence)],
);

export const rawPiEvents = sqliteTable(
  'raw_pi_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    source: text('source', { enum: ['stdout', 'stderr', 'lifecycle', 'rpc'] }).notNull(),
    eventJson: text('event_json').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [index('raw_pi_events_run_created_idx').on(table.runId, table.createdAt)],
);

export const envVars = sqliteTable(
  'env_vars',
  {
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    algorithm: text('algorithm').notNull().default('aes-256-gcm'),
    keyVersion: integer('key_version').notNull().default(1),
    nonce: text('nonce').notNull(),
    ciphertext: text('ciphertext').notNull(),
    authTag: text('auth_tag').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [primaryKey({ columns: [table.agentId, table.name] })],
);

export const workerContainers = sqliteTable('worker_containers', {
  agentId: text('agent_id')
    .primaryKey()
    .references(() => agents.id, { onDelete: 'cascade' }),
  dockerContainerId: text('docker_container_id').notNull().unique(),
  image: text('image').notNull(),
  state: text('state').notNull(),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  lastSeenAt: text('last_seen_at'),
  idleSince: text('idle_since'),
  probeJson: text('probe_json'),
});
