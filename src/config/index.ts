import path from 'node:path';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';

export interface WorkerDefaultsConfig {
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly pids: number;
}

export interface WorkerMaximumsConfig {
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly pids: number;
}

export interface AppConfig {
  readonly nodeEnv: string;
  readonly host: string;
  readonly port: number;
  readonly apiToken: string;
  readonly encryptionKey: string;
  readonly dataDir: string;
  readonly defaultModel?: string;
  readonly githubToken?: string;
  readonly workerImage: string;
  readonly containerIdleTtlSeconds: number;
  readonly runTimeoutSeconds: number;
  readonly gitAuthorName: string;
  readonly gitAuthorEmail: string;
  readonly logLevel: LogLevel;
  readonly exposeThinkingEvents: boolean;
  readonly debugRawPiEvents: boolean;
  readonly rawPiEventMaxBytes: number;
  readonly workerDefaults: WorkerDefaultsConfig;
  readonly workerMaximums: WorkerMaximumsConfig;
}

export const DEFAULT_CONFIG_VALUES = Object.freeze({
  nodeEnv: 'development',
  host: '0.0.0.0',
  port: 3000,
  dataDir: '/var/lib/pi-cloud',
  workerImage: 'pi-cloud-worker:latest',
  containerIdleTtlSeconds: 14_400,
  runTimeoutSeconds: 7_200,
  gitAuthorName: 'pi-cloud[bot]',
  gitAuthorEmail: 'pi-cloud@users.noreply.github.com',
  logLevel: 'info' satisfies LogLevel,
  exposeThinkingEvents: false,
  debugRawPiEvents: false,
  rawPiEventMaxBytes: 256 * 1024,
  workerDefaults: {
    cpus: 2,
    memoryBytes: 4 * 1024 * 1024 * 1024,
    pids: 1_024,
  },
});

const LOG_LEVELS = new Set<LogLevel>(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']);

type EnvInput = Record<string, string | undefined>;

export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid Pi Cloud configuration:\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

export function loadConfig(env: EnvInput = process.env): AppConfig {
  const issues: string[] = [];

  const nodeEnv = readOptionalString(env, issues, 'NODE_ENV', DEFAULT_CONFIG_VALUES.nodeEnv);
  const host = readOptionalString(env, issues, 'PI_CLOUD_HOST', DEFAULT_CONFIG_VALUES.host);
  const port = readInteger(env, issues, 'PI_CLOUD_PORT', DEFAULT_CONFIG_VALUES.port, { min: 0, max: 65_535 });
  const apiToken = readRequiredString(env, issues, 'PI_CLOUD_API_TOKEN', { minLength: 8 });
  const encryptionKey = readRequiredString(env, issues, 'PI_CLOUD_ENCRYPTION_KEY', { minLength: 32 });
  const dataDir = readOptionalString(env, issues, 'PI_CLOUD_DATA_DIR', DEFAULT_CONFIG_VALUES.dataDir);
  const defaultModel = readOptionalString(env, issues, 'PI_CLOUD_DEFAULT_MODEL');
  const githubToken = readOptionalString(env, issues, 'PI_CLOUD_GITHUB_TOKEN');
  const workerImage = readOptionalString(env, issues, 'PI_CLOUD_WORKER_IMAGE', DEFAULT_CONFIG_VALUES.workerImage);
  const containerIdleTtlSeconds = readInteger(
    env,
    issues,
    'PI_CLOUD_CONTAINER_IDLE_TTL_SECONDS',
    DEFAULT_CONFIG_VALUES.containerIdleTtlSeconds,
    { min: 0 },
  );
  const runTimeoutSeconds = readInteger(env, issues, 'PI_CLOUD_RUN_TIMEOUT_SECONDS', DEFAULT_CONFIG_VALUES.runTimeoutSeconds, {
    min: 1,
  });
  const gitAuthorName = readOptionalString(env, issues, 'PI_CLOUD_GIT_AUTHOR_NAME', DEFAULT_CONFIG_VALUES.gitAuthorName);
  const gitAuthorEmail = readOptionalString(
    env,
    issues,
    'PI_CLOUD_GIT_AUTHOR_EMAIL',
    DEFAULT_CONFIG_VALUES.gitAuthorEmail,
  );
  const logLevel = readLogLevel(env, issues, 'PI_CLOUD_LOG_LEVEL', DEFAULT_CONFIG_VALUES.logLevel);
  const exposeThinkingEvents = readBoolean(
    env,
    issues,
    'PI_CLOUD_ENABLE_THINKING_EVENTS',
    DEFAULT_CONFIG_VALUES.exposeThinkingEvents,
  );
  const debugRawPiEvents = readBoolean(
    env,
    issues,
    'PI_CLOUD_DEBUG_RAW_PI_EVENTS',
    DEFAULT_CONFIG_VALUES.debugRawPiEvents,
  );
  const rawPiEventMaxBytes = readInteger(
    env,
    issues,
    'PI_CLOUD_RAW_PI_EVENT_MAX_BYTES',
    DEFAULT_CONFIG_VALUES.rawPiEventMaxBytes,
    { min: 1024 },
  );
  const workerDefaults: WorkerDefaultsConfig = {
    cpus: readNumber(env, issues, 'PI_CLOUD_DEFAULT_WORKER_CPUS', DEFAULT_CONFIG_VALUES.workerDefaults.cpus, {
      minExclusive: 0,
    }),
    memoryBytes: readInteger(
      env,
      issues,
      'PI_CLOUD_DEFAULT_WORKER_MEMORY_BYTES',
      DEFAULT_CONFIG_VALUES.workerDefaults.memoryBytes,
      { min: 1 },
    ),
    pids: readInteger(env, issues, 'PI_CLOUD_DEFAULT_WORKER_PIDS', DEFAULT_CONFIG_VALUES.workerDefaults.pids, {
      min: 1,
    }),
  };
  const workerMaximums: WorkerMaximumsConfig = {
    cpus: readNumber(env, issues, 'PI_CLOUD_MAX_WORKER_CPUS', workerDefaults.cpus, {
      minExclusive: 0,
    }),
    memoryBytes: readInteger(env, issues, 'PI_CLOUD_MAX_WORKER_MEMORY_BYTES', workerDefaults.memoryBytes, { min: 1 }),
    pids: readInteger(env, issues, 'PI_CLOUD_MAX_WORKER_PIDS', workerDefaults.pids, { min: 1 }),
  };

  if (!path.isAbsolute(dataDir)) {
    issues.push('PI_CLOUD_DATA_DIR must be an absolute path');
  }

  if (!gitAuthorEmail.includes('@') || /\s/.test(gitAuthorEmail)) {
    issues.push('PI_CLOUD_GIT_AUTHOR_EMAIL must be an email-like value without whitespace');
  }

  if (workerDefaults.cpus > workerMaximums.cpus) {
    issues.push('PI_CLOUD_DEFAULT_WORKER_CPUS must be less than or equal to PI_CLOUD_MAX_WORKER_CPUS');
  }

  if (workerDefaults.memoryBytes > workerMaximums.memoryBytes) {
    issues.push('PI_CLOUD_DEFAULT_WORKER_MEMORY_BYTES must be less than or equal to PI_CLOUD_MAX_WORKER_MEMORY_BYTES');
  }

  if (workerDefaults.pids > workerMaximums.pids) {
    issues.push('PI_CLOUD_DEFAULT_WORKER_PIDS must be less than or equal to PI_CLOUD_MAX_WORKER_PIDS');
  }

  if (issues.length > 0) {
    throw new ConfigError(issues);
  }

  return {
    nodeEnv,
    host,
    port,
    apiToken,
    encryptionKey,
    dataDir,
    defaultModel,
    githubToken,
    workerImage,
    containerIdleTtlSeconds,
    runTimeoutSeconds,
    gitAuthorName,
    gitAuthorEmail,
    logLevel,
    exposeThinkingEvents,
    debugRawPiEvents,
    rawPiEventMaxBytes,
    workerDefaults,
    workerMaximums,
  };
}

export function configForLogging(config: AppConfig): Record<string, unknown> {
  return {
    nodeEnv: config.nodeEnv,
    host: config.host,
    port: config.port,
    dataDir: config.dataDir,
    apiTokenConfigured: config.apiToken.length > 0,
    encryptionKeyConfigured: config.encryptionKey.length > 0,
    defaultModel: config.defaultModel,
    githubTokenConfigured: config.githubToken !== undefined,
    workerImage: config.workerImage,
    containerIdleTtlSeconds: config.containerIdleTtlSeconds,
    runTimeoutSeconds: config.runTimeoutSeconds,
    gitAuthorName: config.gitAuthorName,
    gitAuthorEmail: config.gitAuthorEmail,
    logLevel: config.logLevel,
    exposeThinkingEvents: config.exposeThinkingEvents,
    debugRawPiEvents: config.debugRawPiEvents,
    rawPiEventMaxBytes: config.rawPiEventMaxBytes,
    workerDefaults: config.workerDefaults,
    workerMaximums: config.workerMaximums,
  };
}

function readRequiredString(
  env: EnvInput,
  issues: string[],
  name: string,
  options: { readonly minLength?: number } = {},
): string {
  const value = env[name]?.trim();

  if (value === undefined || value.length === 0) {
    issues.push(`${name} is required`);
    return '';
  }

  if (options.minLength !== undefined && value.length < options.minLength) {
    issues.push(`${name} must be at least ${options.minLength} characters`);
  }

  return value;
}

function readOptionalString(env: EnvInput, issues: string[], name: string, defaultValue: string): string;
function readOptionalString(env: EnvInput, issues: string[], name: string, defaultValue?: string): string | undefined;
function readOptionalString(env: EnvInput, issues: string[], name: string, defaultValue?: string): string | undefined {
  const rawValue = env[name];

  if (rawValue === undefined) {
    return defaultValue;
  }

  const value = rawValue.trim();
  if (value.length === 0) {
    issues.push(`${name} must not be empty when set`);
    return defaultValue;
  }

  return value;
}

function readInteger(
  env: EnvInput,
  issues: string[],
  name: string,
  defaultValue: number,
  bounds: { readonly min?: number; readonly max?: number } = {},
): number {
  const rawValue = env[name];

  if (rawValue === undefined) {
    return defaultValue;
  }

  const value = rawValue.trim();
  if (!/^-?\d+$/.test(value)) {
    issues.push(`${name} must be an integer`);
    return defaultValue;
  }

  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed)) {
    issues.push(`${name} must be a safe integer`);
    return defaultValue;
  }

  if (bounds.min !== undefined && parsed < bounds.min) {
    issues.push(`${name} must be greater than or equal to ${bounds.min}`);
  }

  if (bounds.max !== undefined && parsed > bounds.max) {
    issues.push(`${name} must be less than or equal to ${bounds.max}`);
  }

  return parsed;
}

function readNumber(
  env: EnvInput,
  issues: string[],
  name: string,
  defaultValue: number,
  bounds: { readonly minExclusive?: number } = {},
): number {
  const rawValue = env[name];

  if (rawValue === undefined) {
    return defaultValue;
  }

  const parsed = Number(rawValue.trim());
  if (!Number.isFinite(parsed)) {
    issues.push(`${name} must be a finite number`);
    return defaultValue;
  }

  if (bounds.minExclusive !== undefined && parsed <= bounds.minExclusive) {
    issues.push(`${name} must be greater than ${bounds.minExclusive}`);
  }

  return parsed;
}

function readBoolean(env: EnvInput, issues: string[], name: string, defaultValue: boolean): boolean {
  const rawValue = env[name];

  if (rawValue === undefined) {
    return defaultValue;
  }

  const normalized = rawValue.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) {
    return true;
  }

  if (['0', 'false', 'no', 'off'].includes(normalized)) {
    return false;
  }

  issues.push(`${name} must be a boolean value`);
  return defaultValue;
}

function readLogLevel(env: EnvInput, issues: string[], name: string, defaultValue: LogLevel): LogLevel {
  const rawValue = env[name];

  if (rawValue === undefined) {
    return defaultValue;
  }

  const value = rawValue.trim().toLowerCase();
  if (!LOG_LEVELS.has(value as LogLevel)) {
    issues.push(`${name} must be one of ${Array.from(LOG_LEVELS).join(', ')}`);
    return defaultValue;
  }

  return value as LogLevel;
}
