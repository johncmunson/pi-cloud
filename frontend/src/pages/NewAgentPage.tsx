import { useMemo, useState, type FormEvent, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import {
  ApiClientError,
  createApiClient,
  isApiClientError,
  type CreateAgentRequest,
  type CreateAgentResponse,
  type NormalizedApiError,
} from '../api/client';
import { useAuth } from '../auth/AuthProvider';

type ResourceLimitKey = keyof NonNullable<CreateAgentRequest['resourceLimits']>;

type FieldErrors = Partial<Record<'repoUrl' | 'promptText' | 'envVars' | 'resourceLimits', string>>;

interface EnvVarFormEntry {
  readonly key: string;
  readonly value: string;
}

export interface CreateAgentFormValues {
  readonly name: string;
  readonly repoUrl: string;
  readonly startingRef: string;
  readonly promptText: string;
  readonly model: string;
  readonly branchName: string;
  readonly envVars: readonly EnvVarFormEntry[];
  readonly setupCommand: string;
  readonly workerImage: string;
  readonly resourceLimits: Partial<Record<ResourceLimitKey, string>>;
}

const EMPTY_FORM_VALUES: CreateAgentFormValues = {
  name: '',
  repoUrl: '',
  startingRef: '',
  promptText: '',
  model: '',
  branchName: '',
  envVars: [{ key: '', value: '' }],
  setupCommand: '',
  workerImage: '',
  resourceLimits: {},
};

const RESOURCE_LIMITS: ReadonlyArray<{
  readonly key: ResourceLimitKey;
  readonly label: string;
  readonly min: number;
  readonly step: string;
  readonly help: string;
  readonly integer: boolean;
}> = [
  { key: 'cpus', label: 'CPUs', min: 0.01, step: '0.1', help: 'Positive CPU limit, for example 2.', integer: false },
  { key: 'memoryMiB', label: 'Memory MiB', min: 1, step: '1', help: 'Integer MiB limit, for example 4096.', integer: true },
  { key: 'pids', label: 'PIDs', min: 1, step: '1', help: 'Integer PID limit, for example 1024.', integer: true },
  {
    key: 'runTimeoutSeconds',
    label: 'Run timeout seconds',
    min: 1,
    step: '1',
    help: 'Integer total run timeout in seconds.',
    integer: true,
  },
  {
    key: 'containerIdleTtlSeconds',
    label: 'Container idle TTL seconds',
    min: 0,
    step: '1',
    help: 'Integer hot-worker retention TTL. Use 0 to remove immediately.',
    integer: true,
  },
];

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function NewAgentPage() {
  const { token } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const apiClient = useMemo(() => createApiClient({ token }), [token]);
  const [values, setValues] = useState<CreateAgentFormValues>(EMPTY_FORM_VALUES);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<NormalizedApiError | null>(null);

  const createAgentMutation = useMutation({
    mutationFn: (payload: CreateAgentRequest) => apiClient.createAgent(payload),
    onSuccess: async (response) => {
      await queryClient.invalidateQueries({ queryKey: ['agents'] });
      navigate(getCreateAgentRedirect(response), { replace: true });
    },
    onError: (error) => {
      setFormError(toNormalizedError(error));
    },
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFormError(null);

    const nextFieldErrors = validateCreateAgentForm(values);
    setFieldErrors(nextFieldErrors);
    if (Object.keys(nextFieldErrors).length > 0) {
      return;
    }

    createAgentMutation.mutate(buildCreateAgentPayload(values));
  };

  const updateValue = (key: keyof Omit<CreateAgentFormValues, 'envVars' | 'resourceLimits'>, value: string) => {
    setValues((current) => ({ ...current, [key]: value }));
  };

  const updateEnvVar = (index: number, key: keyof EnvVarFormEntry, value: string) => {
    setValues((current) => ({
      ...current,
      envVars: current.envVars.map((entry, entryIndex) =>
        entryIndex === index ? { ...entry, [key]: value } : entry,
      ),
    }));
  };

  const addEnvVar = () => {
    setValues((current) => ({ ...current, envVars: [...current.envVars, { key: '', value: '' }] }));
  };

  const removeEnvVar = (index: number) => {
    setValues((current) => {
      const nextEntries = current.envVars.filter((_, entryIndex) => entryIndex !== index);
      return { ...current, envVars: nextEntries.length === 0 ? [{ key: '', value: '' }] : nextEntries };
    });
  };

  const updateResourceLimit = (key: ResourceLimitKey, value: string) => {
    setValues((current) => ({ ...current, resourceLimits: { ...current.resourceLimits, [key]: value } }));
  };

  return (
    <section className="card form-card">
      <div className="page-title-row">
        <div>
          <p className="eyebrow">Agents</p>
          <h1>Create agent</h1>
          <p>Create a durable Pi Agent and its initial run without hand-writing JSON.</p>
        </div>
        <Link to="/agents">Back to agents</Link>
      </div>

      <form className="agent-form" noValidate onSubmit={handleSubmit}>
        <fieldset>
          <legend>Required setup</legend>
          <div className="field-grid two-columns">
            <FormField label="Repository URL" htmlFor="repo-url" error={fieldErrors.repoUrl} required>
              <input
                id="repo-url"
                name="repo-url"
                type="url"
                required
                placeholder="https://github.com/example/widgets"
                value={values.repoUrl}
                onChange={(event) => updateValue('repoUrl', event.target.value)}
                aria-invalid={fieldErrors.repoUrl === undefined ? undefined : true}
                aria-describedby={fieldErrors.repoUrl === undefined ? undefined : 'repo-url-error'}
              />
            </FormField>
            <FormField label="Starting ref" htmlFor="starting-ref" help="Optional branch, tag, or commit-ish.">
              <input
                id="starting-ref"
                name="starting-ref"
                placeholder="main"
                value={values.startingRef}
                onChange={(event) => updateValue('startingRef', event.target.value)}
              />
            </FormField>
          </div>
          <FormField label="Initial prompt" htmlFor="initial-prompt" error={fieldErrors.promptText} required>
            <textarea
              id="initial-prompt"
              name="initial-prompt"
              required
              rows={7}
              placeholder="Describe the work this agent should perform."
              value={values.promptText}
              onChange={(event) => updateValue('promptText', event.target.value)}
              aria-invalid={fieldErrors.promptText === undefined ? undefined : true}
              aria-describedby={fieldErrors.promptText === undefined ? undefined : 'initial-prompt-error'}
            />
          </FormField>
        </fieldset>

        <fieldset>
          <legend>Agent metadata and runtime</legend>
          <div className="field-grid two-columns">
            <FormField label="Name" htmlFor="agent-name" help="Optional display name.">
              <input
                id="agent-name"
                name="agent-name"
                placeholder="Retry work"
                value={values.name}
                onChange={(event) => updateValue('name', event.target.value)}
              />
            </FormField>
            <FormField label="Model" htmlFor="model" help="Optional only when the server has a default model.">
              <input
                id="model"
                name="model"
                placeholder="claude-sonnet-4"
                value={values.model}
                onChange={(event) => updateValue('model', event.target.value)}
              />
            </FormField>
            <FormField label="Branch name" htmlFor="branch-name" help="Optional explicit working branch.">
              <input
                id="branch-name"
                name="branch-name"
                placeholder="pi/retry-work"
                value={values.branchName}
                onChange={(event) => updateValue('branchName', event.target.value)}
              />
            </FormField>
            <FormField label="Worker image" htmlFor="worker-image" help="Optional image derived from the default worker image.">
              <input
                id="worker-image"
                name="worker-image"
                placeholder="ghcr.io/example/pi-cloud-worker:latest"
                value={values.workerImage}
                onChange={(event) => updateValue('workerImage', event.target.value)}
              />
            </FormField>
          </div>
          <FormField label="Setup command" htmlFor="setup-command" help="Optional command run in each cold container.">
            <input
              id="setup-command"
              name="setup-command"
              placeholder="pnpm install"
              value={values.setupCommand}
              onChange={(event) => updateValue('setupCommand', event.target.value)}
            />
          </FormField>
        </fieldset>

        <fieldset>
          <legend>Environment variables and secrets</legend>
          <p className="field-help">Values are sent only on creation and are not shown by the API afterward.</p>
          {fieldErrors.envVars ? (
            <p className="field-error" id="env-vars-error">
              {fieldErrors.envVars}
            </p>
          ) : null}
          <div className="env-var-list">
            {values.envVars.map((entry, index) => (
              <div className="env-var-row" key={index}>
                <input
                  aria-label={`Environment variable ${index + 1} name`}
                  placeholder="GITHUB_TOKEN"
                  value={entry.key}
                  onChange={(event) => updateEnvVar(index, 'key', event.target.value)}
                />
                <input
                  aria-label={`Environment variable ${index + 1} value`}
                  type="password"
                  placeholder="secret value"
                  value={entry.value}
                  onChange={(event) => updateEnvVar(index, 'value', event.target.value)}
                />
                <button className="secondary-button" type="button" onClick={() => removeEnvVar(index)}>
                  Remove
                </button>
              </div>
            ))}
          </div>
          <button className="secondary-button" type="button" onClick={addEnvVar}>
            Add env var
          </button>
        </fieldset>

        <fieldset>
          <legend>Resource limits</legend>
          <p className="field-help">Optional per-agent overrides. Leave blank to use backend defaults.</p>
          {fieldErrors.resourceLimits ? (
            <p className="field-error" id="resource-limits-error">
              {fieldErrors.resourceLimits}
            </p>
          ) : null}
          <div className="field-grid two-columns">
            {RESOURCE_LIMITS.map((limit) => (
              <FormField key={limit.key} label={limit.label} htmlFor={limit.key} help={limit.help}>
                <input
                  id={limit.key}
                  name={limit.key}
                  type="number"
                  min={limit.min}
                  step={limit.step}
                  value={values.resourceLimits[limit.key] ?? ''}
                  onChange={(event) => updateResourceLimit(limit.key, event.target.value)}
                />
              </FormField>
            ))}
          </div>
        </fieldset>

        {formError ? (
          <div className="notice error-notice" role="alert">
            <strong>{formError.message}</strong>
            <span>
              {' '}
              Code: {formError.code}
              {formError.status === null ? '' : ` · HTTP ${formError.status}`}
            </span>
          </div>
        ) : null}

        <div className="actions-row">
          <button type="submit" disabled={createAgentMutation.isPending}>
            {createAgentMutation.isPending ? 'Creating…' : 'Create agent'}
          </button>
          <Link className="secondary-link" to="/agents">
            Cancel
          </Link>
        </div>
      </form>
    </section>
  );
}

function FormField({
  children,
  error,
  help,
  htmlFor,
  label,
  required = false,
}: {
  readonly children: ReactNode;
  readonly error?: string;
  readonly help?: string;
  readonly htmlFor: string;
  readonly label: string;
  readonly required?: boolean;
}) {
  return (
    <div className="form-field">
      <label htmlFor={htmlFor}>
        {label}
        {required ? <span aria-label="required"> *</span> : null}
      </label>
      {children}
      {help ? <small className="field-help">{help}</small> : null}
      {error ? (
        <small className="field-error" id={`${htmlFor}-error`}>
          {error}
        </small>
      ) : null}
    </div>
  );
}

export function validateCreateAgentForm(values: CreateAgentFormValues): FieldErrors {
  const errors: FieldErrors = {};

  if (cleanString(values.repoUrl) === undefined) {
    errors.repoUrl = 'Repository URL is required.';
  }

  if (cleanString(values.promptText) === undefined) {
    errors.promptText = 'Initial prompt is required.';
  }

  const envError = validateEnvVars(values.envVars);
  if (envError !== undefined) {
    errors.envVars = envError;
  }

  const resourceError = validateResourceLimits(values.resourceLimits);
  if (resourceError !== undefined) {
    errors.resourceLimits = resourceError;
  }

  return errors;
}

export function buildCreateAgentPayload(values: CreateAgentFormValues): CreateAgentRequest {
  const repo: CreateAgentRequest['repo'] = { url: cleanString(values.repoUrl) ?? '' };
  const startingRef = cleanString(values.startingRef);
  if (startingRef !== undefined) {
    repo.startingRef = startingRef;
  }

  const payload: CreateAgentRequest = {
    prompt: { text: cleanString(values.promptText) ?? '' },
    repo,
  };

  assignString(payload, 'name', values.name);
  assignString(payload, 'model', values.model);
  assignString(payload, 'branchName', values.branchName);
  assignString(payload, 'setupCommand', values.setupCommand);
  assignString(payload, 'workerImage', values.workerImage);

  const envVars = buildEnvVars(values.envVars);
  if (Object.keys(envVars).length > 0) {
    payload.envVars = envVars;
  }

  const resourceLimits = buildResourceLimits(values.resourceLimits);
  if (Object.keys(resourceLimits).length > 0) {
    payload.resourceLimits = resourceLimits;
  }

  return payload;
}

export function getCreateAgentRedirect(response: CreateAgentResponse): string {
  if (response.run.id.length > 0) {
    return `/agents/${encodeURIComponent(response.agent.id)}/runs/${encodeURIComponent(response.run.id)}`;
  }

  return `/agents/${encodeURIComponent(response.agent.id)}`;
}

function validateEnvVars(entries: readonly EnvVarFormEntry[]): string | undefined {
  const seen = new Set<string>();

  for (const entry of entries) {
    const key = cleanString(entry.key);
    const value = cleanString(entry.value);

    if (key === undefined && value === undefined) {
      continue;
    }

    if (key === undefined || value === undefined) {
      return 'Each environment variable needs both a name and a non-empty value.';
    }

    if (!ENV_VAR_NAME_PATTERN.test(key)) {
      return 'Environment variable names must start with a letter or underscore and contain only letters, numbers, and underscores.';
    }

    if (seen.has(key)) {
      return `Environment variable ${key} is duplicated.`;
    }
    seen.add(key);
  }

  return undefined;
}

function validateResourceLimits(resourceLimits: Partial<Record<ResourceLimitKey, string>>): string | undefined {
  for (const limit of RESOURCE_LIMITS) {
    const rawValue = cleanString(resourceLimits[limit.key]);
    if (rawValue === undefined) {
      continue;
    }

    const parsedValue = Number(rawValue);
    if (!Number.isFinite(parsedValue)) {
      return `${limit.label} must be a number.`;
    }

    if (limit.integer && !Number.isInteger(parsedValue)) {
      return `${limit.label} must be an integer.`;
    }

    if (parsedValue < limit.min) {
      return `${limit.label} must be at least ${limit.min}.`;
    }
  }

  return undefined;
}

function buildEnvVars(entries: readonly EnvVarFormEntry[]): NonNullable<CreateAgentRequest['envVars']> {
  return entries.reduce<NonNullable<CreateAgentRequest['envVars']>>((envVars, entry) => {
    const key = cleanString(entry.key);
    const value = cleanString(entry.value);
    if (key !== undefined && value !== undefined) {
      envVars[key] = value;
    }
    return envVars;
  }, {});
}

function buildResourceLimits(
  resourceLimits: Partial<Record<ResourceLimitKey, string>>,
): NonNullable<CreateAgentRequest['resourceLimits']> {
  return RESOURCE_LIMITS.reduce<NonNullable<CreateAgentRequest['resourceLimits']>>((limits, limit) => {
    const rawValue = cleanString(resourceLimits[limit.key]);
    if (rawValue !== undefined) {
      limits[limit.key] = Number(rawValue);
    }
    return limits;
  }, {});
}

function assignString<T extends keyof CreateAgentRequest>(
  payload: CreateAgentRequest,
  key: T,
  value: string,
): void {
  const cleaned = cleanString(value);
  if (cleaned !== undefined) {
    payload[key] = cleaned as CreateAgentRequest[T];
  }
}

function cleanString(value: string | undefined): string | undefined {
  const trimmedValue = value?.trim();
  return trimmedValue === undefined || trimmedValue.length === 0 ? undefined : trimmedValue;
}

function toNormalizedError(error: unknown): NormalizedApiError {
  if (isApiClientError(error)) {
    return error.normalized;
  }

  if (error instanceof Error) {
    return new ApiClientError({
      code: 'client_error',
      message: error.message,
      phase: null,
      retryable: false,
      status: null,
    }).normalized;
  }

  return {
    code: 'client_error',
    message: 'Unexpected client error',
    phase: null,
    retryable: false,
    status: null,
  };
}
