import { GitHubRepoUrlParseError, parseGitHubRepoUrl } from '../git/index.js';
import { validateEnvVarName } from '../secrets/index.js';
import { validationError } from './errors.js';

export type JsonRecord = Record<string, unknown>;

export interface ValidatedCreateAgentRequest {
  readonly promptText: string;
  readonly repoUrl: string;
  readonly startingRef?: string;
  readonly name?: string;
  readonly model?: string;
  readonly branchName?: string;
  readonly envVars: Readonly<Record<string, string>>;
  readonly setupCommand?: string;
  readonly workerImage?: string;
  readonly resourceLimits: JsonRecord;
}

export interface ValidatedCreateRunRequest {
  readonly promptText: string;
}

const CREATE_AGENT_FIELDS = new Set([
  'prompt',
  'repo',
  'name',
  'model',
  'branchName',
  'envVars',
  'setupCommand',
  'workerImage',
  'resourceLimits',
]);
const CREATE_RUN_FIELDS = new Set(['prompt']);
const PROMPT_FIELDS = new Set(['text']);
const REPO_FIELDS = new Set(['url', 'startingRef']);
const RESOURCE_LIMIT_FIELDS = new Set(['cpus', 'memoryBytes', 'pids', 'runTimeoutSeconds', 'containerIdleTtlSeconds']);
const CANCEL_FIELDS = new Set(['reason']);

export function validateCreateAgentRequest(body: unknown): ValidatedCreateAgentRequest {
  const record = requireObject(body, 'Request body must be a JSON object');
  rejectUnsupportedFields(record, CREATE_AGENT_FIELDS);

  const prompt = requireObject(record.prompt, 'prompt must be a JSON object');
  rejectUnsupportedFields(prompt, PROMPT_FIELDS, 'prompt');
  const promptText = requireNonEmptyString(prompt.text, 'prompt.text');

  const repo = requireObject(record.repo, 'repo must be a JSON object');
  rejectUnsupportedFields(repo, REPO_FIELDS, 'repo');
  const repoUrl = validateGithubRepoUrl(requireNonEmptyString(repo.url, 'repo.url'));

  const startingRef = optionalNonEmptyString(repo.startingRef, 'repo.startingRef');
  const name = optionalNonEmptyString(record.name, 'name');
  const model = optionalNonEmptyString(record.model, 'model');
  const branchName = optionalNonEmptyString(record.branchName, 'branchName');
  const setupCommand = optionalNonEmptyString(record.setupCommand, 'setupCommand');
  const workerImage = optionalNonEmptyString(record.workerImage, 'workerImage');
  const envVars = validateEnvVars(record.envVars);
  const resourceLimits = validateResourceLimits(record.resourceLimits);

  return {
    promptText,
    repoUrl,
    startingRef,
    name,
    model,
    branchName,
    envVars,
    setupCommand,
    workerImage,
    resourceLimits,
  };
}

export function validateCreateRunRequest(body: unknown): ValidatedCreateRunRequest {
  const record = requireObject(body, 'Request body must be a JSON object');
  rejectUnsupportedFields(record, CREATE_RUN_FIELDS);

  const prompt = requireObject(record.prompt, 'prompt must be a JSON object');
  rejectUnsupportedFields(prompt, PROMPT_FIELDS, 'prompt');

  return {
    promptText: requireNonEmptyString(prompt.text, 'prompt.text'),
  };
}

export function validateCancelRunRequest(body: unknown): void {
  if (body === undefined) {
    return;
  }

  const record = requireObject(body, 'Request body must be a JSON object');
  rejectUnsupportedFields(record, CANCEL_FIELDS);

  if (record.reason !== undefined) {
    optionalNonEmptyString(record.reason, 'reason');
  }
}

export function validateGithubRepoUrl(value: string): string {
  const trimmed = value.trim();

  try {
    parseGitHubRepoUrl(trimmed);
  } catch (error) {
    if (error instanceof GitHubRepoUrlParseError) {
      throw validationError('invalid_repo_url', 'repo.url must be a GitHub HTTPS repository URL without userinfo');
    }

    throw error;
  }

  return trimmed;
}

export function resolveAgentModel(explicitModel: string | undefined, defaultModel: string | undefined): string {
  if (explicitModel !== undefined) {
    return explicitModel;
  }

  if (defaultModel !== undefined) {
    return defaultModel;
  }

  throw validationError('model_required', 'model is required when PI_CLOUD_DEFAULT_MODEL is not configured');
}

function requireObject(value: unknown, message: string): JsonRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw validationError('validation_error', message);
  }

  return value as JsonRecord;
}

function rejectUnsupportedFields(record: JsonRecord, allowedFields: ReadonlySet<string>, path?: string): void {
  for (const field of Object.keys(record)) {
    if (!allowedFields.has(field)) {
      const fieldPath = path === undefined ? field : `${path}.${field}`;
      throw validationError('unsupported_field', `${fieldPath} is not supported by this endpoint`);
    }
  }
}

function requireNonEmptyString(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw validationError('validation_error', `${path} must be a non-empty string`);
  }

  return value;
}

function optionalNonEmptyString(value: unknown, path: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }

  return requireNonEmptyString(value, path);
}

function validateEnvVars(value: unknown): Readonly<Record<string, string>> {
  if (value === undefined) {
    return {};
  }

  const record = requireObject(value, 'envVars must be a JSON object');
  const envVars: Record<string, string> = {};

  for (const [name, envValue] of Object.entries(record)) {
    const nameError = validateEnvVarName(name);
    if (nameError !== undefined) {
      throw validationError('invalid_env_var_name', nameError);
    }

    if (typeof envValue !== 'string') {
      throw validationError('validation_error', `envVars.${name} must be a string`);
    }

    envVars[name] = envValue;
  }

  return envVars;
}

function validateResourceLimits(value: unknown): JsonRecord {
  if (value === undefined) {
    return {};
  }

  const record = requireObject(value, 'resourceLimits must be a JSON object');
  rejectUnsupportedFields(record, RESOURCE_LIMIT_FIELDS, 'resourceLimits');

  const output: JsonRecord = {};
  for (const [name, limitValue] of Object.entries(record)) {
    const mayBeZero = name === 'containerIdleTtlSeconds';
    if (typeof limitValue !== 'number' || !Number.isFinite(limitValue) || limitValue < 0 || (!mayBeZero && limitValue === 0)) {
      throw validationError('validation_error', `resourceLimits.${name} must be ${mayBeZero ? 'a non-negative number' : 'a positive number'}`);
    }

    output[name] = limitValue;
  }

  return output;
}
