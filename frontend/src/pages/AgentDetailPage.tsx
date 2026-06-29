import { useMemo, useState, type FormEvent } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  createApiClient,
  isApiClientError,
  type Agent,
  type CreateRunRequest,
  type CreateRunResponse,
  type NormalizedApiError,
  type RunSummary,
} from '../api/client';
import { useAuth } from '../auth/AuthProvider';

const ACTIVE_RUN_STATUSES = new Set<RunSummary['status']>(['CREATING', 'RUNNING']);

export function AgentDetailPage() {
  const { agentId: routeAgentId } = useParams();
  const agentId = routeAgentId ?? '';
  const { token } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const apiClient = useMemo(() => createApiClient({ token }), [token]);
  const [followUpPrompt, setFollowUpPrompt] = useState('');
  const [followUpError, setFollowUpError] = useState<NormalizedApiError | null>(null);
  const [deleteConfirmation, setDeleteConfirmation] = useState('');
  const [deleteError, setDeleteError] = useState<NormalizedApiError | null>(null);

  const agentQuery = useQuery({
    queryKey: ['agents', agentId],
    queryFn: ({ signal }) => apiClient.getAgent(agentId, signal),
    enabled: agentId.length > 0,
  });

  const runsQuery = useQuery({
    queryKey: ['agents', agentId, 'runs'],
    queryFn: ({ signal }) => apiClient.listRuns(agentId, signal),
    enabled: agentId.length > 0,
  });

  const followUpMutation = useMutation({
    mutationFn: (payload: CreateRunRequest) => apiClient.createRun(agentId, payload),
    onSuccess: async (response) => {
      setFollowUpPrompt('');
      setFollowUpError(null);
      await Promise.all(
        getAgentDetailInvalidationKeys(agentId).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
      );

      const redirectPath = getCreateRunRedirect(response, agentId);
      if (redirectPath !== null) {
        navigate(redirectPath);
      }
    },
    onError: (error) => {
      setFollowUpError(toNormalizedError(error));
    },
  });

  const deleteAgentMutation = useMutation({
    mutationFn: () => apiClient.deleteAgent(agentId),
    onSuccess: async () => {
      setDeleteError(null);
      queryClient.setQueryData<Agent[]>(['agents'], (currentAgents) => removeAgentFromListCache(currentAgents, agentId));
      queryClient.removeQueries({ queryKey: ['agents', agentId] });
      await queryClient.invalidateQueries({ queryKey: ['agents'] });
      navigate('/agents', { replace: true });
    },
    onError: (error) => {
      setDeleteError(toNormalizedError(error));
    },
  });

  const handleFollowUpSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setFollowUpError(null);

    const payload = buildCreateRunPayload(followUpPrompt);
    if (payload === null) {
      setFollowUpError({
        code: 'validation_error',
        message: 'Follow-up prompt is required.',
        phase: 'validation',
        retryable: false,
        status: null,
      });
      return;
    }

    followUpMutation.mutate(payload);
  };

  return (
    <AgentDetailContent
      agent={agentQuery.data}
      agentError={agentQuery.isError ? toNormalizedError(agentQuery.error) : null}
      deleteConfirmation={deleteConfirmation}
      deleteError={deleteError}
      followUpError={followUpError}
      followUpPrompt={followUpPrompt}
      isDeletingAgent={deleteAgentMutation.isPending}
      isLoadingAgent={agentQuery.isLoading}
      isLoadingRuns={runsQuery.isLoading}
      isSubmittingFollowUp={followUpMutation.isPending}
      runs={runsQuery.data}
      runsError={runsQuery.isError ? toNormalizedError(runsQuery.error) : null}
      onDeleteAgent={() => deleteAgentMutation.mutate()}
      onDeleteConfirmationChange={setDeleteConfirmation}
      onFollowUpPromptChange={setFollowUpPrompt}
      onFollowUpSubmit={handleFollowUpSubmit}
    />
  );
}

export function AgentDetailContent({
  agent,
  agentError,
  deleteConfirmation,
  deleteError,
  followUpError,
  followUpPrompt,
  isDeletingAgent,
  isLoadingAgent,
  isLoadingRuns,
  isSubmittingFollowUp,
  runs,
  runsError,
  onDeleteAgent,
  onDeleteConfirmationChange,
  onFollowUpPromptChange,
  onFollowUpSubmit,
}: {
  readonly agent?: Agent;
  readonly agentError: NormalizedApiError | null;
  readonly deleteConfirmation: string;
  readonly deleteError: NormalizedApiError | null;
  readonly followUpError: NormalizedApiError | null;
  readonly followUpPrompt: string;
  readonly isDeletingAgent: boolean;
  readonly isLoadingAgent: boolean;
  readonly isLoadingRuns: boolean;
  readonly isSubmittingFollowUp: boolean;
  readonly runs?: readonly RunSummary[];
  readonly runsError: NormalizedApiError | null;
  readonly onDeleteAgent: () => void;
  readonly onDeleteConfirmationChange: (value: string) => void;
  readonly onFollowUpPromptChange: (value: string) => void;
  readonly onFollowUpSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  if (isLoadingAgent) {
    return (
      <section className="card">
        <p className="eyebrow">Agent detail</p>
        <div className="state-panel" aria-live="polite">
          <strong>Loading agent…</strong>
          <p>Fetching metadata and run history.</p>
        </div>
      </section>
    );
  }

  if (agentError !== null) {
    return (
      <section className="card">
        <div className="page-title-row">
          <div>
            <p className="eyebrow">Agent detail</p>
            <h1>Agent unavailable</h1>
          </div>
          <Link to="/agents">Back to agents</Link>
        </div>
        <ErrorNotice error={agentError} />
      </section>
    );
  }

  if (agent === undefined) {
    return (
      <section className="card">
        <p className="eyebrow">Agent detail</p>
        <div className="state-panel">
          <strong>No agent metadata is available.</strong>
          <Link to="/agents">Back to agents</Link>
        </div>
      </section>
    );
  }

  const followUpDisabledReason = getFollowUpDisabledReason(agent.latestRun);
  const followUpSubmitDisabled =
    isSubmittingFollowUp || followUpDisabledReason !== null || cleanString(followUpPrompt) === undefined;

  return (
    <section className="agent-detail-page">
      <div className="card">
        <div className="page-title-row">
          <div>
            <p className="eyebrow">Agent detail</p>
            <h1>{agent.name ?? agent.id}</h1>
            <p>
              Agent <code>{agent.id}</code> · Created {formatDateTime(agent.createdAt)} · Updated{' '}
              {formatDateTime(agent.updatedAt)}
            </p>
          </div>
          <Link to="/agents">Back to agents</Link>
        </div>

        <div className="badge-group detail-badges">
          <StatusBadge label={agent.worker.state} tone={workerTone(agent.worker.state)} />
          <StatusBadge label={agent.latestRun?.status ?? 'no run'} tone={runTone(agent.latestRun?.status)} />
        </div>

        <section className="detail-section" aria-labelledby="repo-metadata-heading">
          <h2 id="repo-metadata-heading">Repository metadata</h2>
          <dl className="metadata-grid">
            <MetadataItem label="Repository URL">
              <a href={agent.repo.url} rel="noreferrer" target="_blank">
                {agent.repo.url}
              </a>
            </MetadataItem>
            <MetadataItem label="Starting ref">{formatNullable(agent.repo.startingRef)}</MetadataItem>
            <MetadataItem label="Resolved starting ref">{formatNullable(agent.repo.resolvedStartingRef)}</MetadataItem>
            <MetadataItem label="Base commit">{formatNullable(agent.repo.baseCommit)}</MetadataItem>
            <MetadataItem label="Model">{agent.model}</MetadataItem>
          </dl>
        </section>

        <section className="detail-section" aria-labelledby="branch-metadata-heading">
          <h2 id="branch-metadata-heading">Branch metadata</h2>
          <BranchMetadataView branch={agent.branch} />
        </section>

        <section className="detail-section" aria-labelledby="env-vars-heading">
          <h2 id="env-vars-heading">Environment variable names</h2>
          <p className="field-help">Only names are returned by the API. Secret values are never displayed.</p>
          {agent.envVarNames.length === 0 ? (
            <p>No environment variables configured.</p>
          ) : (
            <ul className="inline-list" aria-label="Environment variable names">
              {agent.envVarNames.map((name) => (
                <li key={name}>
                  <code>{name}</code>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="detail-section" aria-labelledby="runtime-heading">
          <h2 id="runtime-heading">Runtime config</h2>
          <dl className="metadata-grid">
            <MetadataItem label="Setup command">{formatNullable(agent.runtime.setupCommand)}</MetadataItem>
            <MetadataItem label="Worker image">{formatNullable(agent.runtime.workerImage)}</MetadataItem>
          </dl>
          <ResourceLimitsView limits={agent.runtime.resourceLimits} />
        </section>

        <section className="detail-section" aria-labelledby="worker-heading">
          <h2 id="worker-heading">Worker state</h2>
          <dl className="metadata-grid">
            <MetadataItem label="State">{agent.worker.state}</MetadataItem>
            <MetadataItem label="Container ID">{formatNullable(agent.worker.containerId)}</MetadataItem>
            <MetadataItem label="Image">{formatNullable(agent.worker.image)}</MetadataItem>
            <MetadataItem label="Cold start">{formatBoolean(agent.worker.coldStart)}</MetadataItem>
            <MetadataItem label="Hot idle expiry">{formatDateTimeOrEmpty(agent.worker.idleExpiresAt)}</MetadataItem>
          </dl>
        </section>

        <section className="detail-section" aria-labelledby="latest-run-heading">
          <h2 id="latest-run-heading">Latest run</h2>
          {agent.latestRun === null || agent.latestRun === undefined ? (
            <p>No runs have been recorded for this agent.</p>
          ) : (
            <RunSummaryCard agentId={agent.id} run={agent.latestRun} />
          )}
        </section>
      </div>

      <div className="card">
        <section aria-labelledby="follow-up-heading">
          <h2 id="follow-up-heading">Submit follow-up prompt</h2>
          <form className="agent-form" onSubmit={onFollowUpSubmit}>
            <div className="form-field">
              <label htmlFor="follow-up-prompt">Prompt</label>
              <textarea
                id="follow-up-prompt"
                rows={6}
                placeholder="Describe the next task for this agent."
                value={followUpPrompt}
                onChange={(event) => onFollowUpPromptChange(event.target.value)}
              />
            </div>
            {followUpDisabledReason === null ? null : (
              <p className="field-help" role="status">
                Follow-up submission is disabled while the latest run is {followUpDisabledReason}.
              </p>
            )}
            {followUpError === null ? null : <ErrorNotice error={followUpError} />}
            <div className="actions-row">
              <button type="submit" disabled={followUpSubmitDisabled} aria-label="Submit follow-up prompt">
                {isSubmittingFollowUp ? 'Submitting…' : 'Submit follow-up'}
              </button>
            </div>
          </form>
        </section>
      </div>

      <div className="card">
        <section aria-labelledby="run-history-heading">
          <h2 id="run-history-heading">Run history</h2>
          {isLoadingRuns ? (
            <div className="state-panel" aria-live="polite">
              <strong>Loading runs…</strong>
              <p>Fetching this agent’s run history.</p>
            </div>
          ) : null}
          {runsError === null ? null : <ErrorNotice error={runsError} />}
          {!isLoadingRuns && runsError === null ? <RunHistory agentId={agent.id} runs={runs ?? []} /> : null}
        </section>
      </div>

      <div className="card danger-card">
        <section aria-labelledby="delete-agent-heading">
          <h2 id="delete-agent-heading">Delete agent</h2>
          <p>Hard-delete this agent and its local durable state. This action cannot be undone.</p>
          <div className="form-field confirmation-field">
            <label htmlFor="delete-confirmation">Type DELETE to confirm</label>
            <input
              id="delete-confirmation"
              value={deleteConfirmation}
              onChange={(event) => onDeleteConfirmationChange(event.target.value)}
            />
          </div>
          {deleteError === null ? null : <ErrorNotice error={deleteError} />}
          <div className="actions-row">
            <button
              className="danger-button"
              type="button"
              disabled={deleteConfirmation !== 'DELETE' || isDeletingAgent}
              aria-label="Delete agent"
              onClick={onDeleteAgent}
            >
              {isDeletingAgent ? 'Deleting…' : 'Delete agent'}
            </button>
          </div>
        </section>
      </div>
    </section>
  );
}

export function buildCreateRunPayload(promptText: string): CreateRunRequest | null {
  const text = cleanString(promptText);
  return text === undefined ? null : { prompt: { text } };
}

export function getCreateRunRedirect(response: CreateRunResponse, agentId: string): string | null {
  return response.run.id.length === 0
    ? null
    : `/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(response.run.id)}`;
}

export function getAgentDetailInvalidationKeys(agentId: string): readonly (readonly unknown[])[] {
  return [['agents'], ['agents', agentId], ['agents', agentId, 'runs']];
}

export function removeAgentFromListCache(agents: readonly Agent[] | undefined, agentId: string): Agent[] | undefined {
  return agents?.filter((agent) => agent.id !== agentId);
}

export function isLatestRunBusy(latestRun: RunSummary | null | undefined): boolean {
  return latestRun !== null && latestRun !== undefined && ACTIVE_RUN_STATUSES.has(latestRun.status);
}

function getFollowUpDisabledReason(latestRun: RunSummary | null | undefined): string | null {
  if (latestRun === null || latestRun === undefined) {
    return null;
  }

  return ACTIVE_RUN_STATUSES.has(latestRun.status) ? latestRun.status : null;
}

function RunHistory({ agentId, runs }: { readonly agentId: string; readonly runs: readonly RunSummary[] }) {
  if (runs.length === 0) {
    return (
      <div className="state-panel empty-state">
        <strong>No run history yet.</strong>
        <p>Submit a follow-up prompt once the agent is idle.</p>
      </div>
    );
  }

  return (
    <div className="run-list" aria-label="Run history">
      {runs.map((run) => (
        <RunSummaryCard agentId={agentId} key={run.id} run={run} />
      ))}
    </div>
  );
}

function RunSummaryCard({ agentId, run }: { readonly agentId: string; readonly run: RunSummary }) {
  return (
    <article className="run-card">
      <div className="agent-card-header">
        <div>
          <h3>
            <Link to={`/agents/${encodeURIComponent(agentId)}/runs/${encodeURIComponent(run.id)}`}>{run.id}</Link>
          </h3>
          <p>{run.promptPreview ?? 'Prompt preview unavailable.'}</p>
        </div>
        <StatusBadge label={run.status} tone={runTone(run.status)} />
      </div>
      <dl className="metadata-grid">
        <MetadataItem label="Created">{formatDateTime(run.createdAt)}</MetadataItem>
        <MetadataItem label="Updated">{formatDateTime(run.updatedAt)}</MetadataItem>
        <MetadataItem label="Started">{formatDateTimeOrEmpty(run.startedAt)}</MetadataItem>
        <MetadataItem label="Finished">{formatDateTimeOrEmpty(run.finishedAt)}</MetadataItem>
        <MetadataItem label="Branch">{formatNullable(run.branch?.name)}</MetadataItem>
        <MetadataItem label="Error code">{formatNullable(run.error?.code)}</MetadataItem>
      </dl>
    </article>
  );
}

function BranchMetadataView({ branch }: { readonly branch: Agent['branch'] }) {
  if (branch === null || branch === undefined) {
    return <p>Branch metadata is pending.</p>;
  }

  return (
    <dl className="metadata-grid">
      <MetadataItem label="Name">{formatNullable(branch.name)}</MetadataItem>
      <MetadataItem label="Explicit">{formatBoolean(branch.explicit)}</MetadataItem>
      <MetadataItem label="Base commit">{formatNullable(branch.baseCommit)}</MetadataItem>
      <MetadataItem label="Starting ref">{formatNullable(branch.startingRef)}</MetadataItem>
      <MetadataItem label="Resolved starting ref">{formatNullable(branch.resolvedStartingRef)}</MetadataItem>
      <MetadataItem label="Remote exists">{formatBoolean(branch.remoteExists)}</MetadataItem>
      <MetadataItem label="Created">{formatDateTimeOrEmpty(branch.createdAt)}</MetadataItem>
    </dl>
  );
}

function ResourceLimitsView({ limits }: { readonly limits: Agent['runtime']['resourceLimits'] }) {
  const entries = Object.entries(limits ?? {}).filter((entry): entry is [string, number] => typeof entry[1] === 'number');

  if (entries.length === 0) {
    return <p className="field-help runtime-defaults">Resource limits use backend defaults.</p>;
  }

  return (
    <dl className="metadata-grid runtime-defaults">
      {entries.map(([key, value]) => (
        <MetadataItem key={key} label={resourceLimitLabel(key)}>
          {formatResourceLimit(key, value)}
        </MetadataItem>
      ))}
    </dl>
  );
}

function MetadataItem({ children, label }: { readonly children: React.ReactNode; readonly label: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function ErrorNotice({ error }: { readonly error: NormalizedApiError }) {
  return (
    <div className="notice error-notice" role="alert">
      <strong>{error.message}</strong>
      <span>
        {' '}
        Code: {error.code}
        {error.phase === null ? '' : ` · Phase: ${error.phase}`}
        {error.status === null ? '' : ` · HTTP ${error.status}`}
      </span>
    </div>
  );
}

function StatusBadge({ label, tone }: { readonly label: string; readonly tone: 'neutral' | 'success' | 'warning' | 'danger' }) {
  return <span className={`status-badge status-badge-${tone}`}>{label}</span>;
}

function workerTone(workerState: Agent['worker']['state']): 'neutral' | 'success' | 'warning' | 'danger' {
  switch (workerState) {
    case 'hot':
      return 'success';
    case 'starting':
    case 'cold':
    case 'removing':
      return 'warning';
    case 'error':
      return 'danger';
    case 'none':
    case 'removed':
      return 'neutral';
  }
}

function runTone(status: RunSummary['status'] | undefined): 'neutral' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'FINISHED':
      return 'success';
    case 'CREATING':
    case 'RUNNING':
      return 'warning';
    case 'ERROR':
    case 'CANCELLED':
      return 'danger';
    default:
      return 'neutral';
  }
}

function resourceLimitLabel(key: string): string {
  switch (key) {
    case 'cpus':
      return 'CPUs';
    case 'memoryMiB':
      return 'Memory MiB';
    case 'pids':
      return 'PIDs';
    case 'runTimeoutSeconds':
      return 'Run timeout seconds';
    case 'containerIdleTtlSeconds':
      return 'Container idle TTL seconds';
    default:
      return key;
  }
}

function formatResourceLimit(key: string, value: number): string {
  if (key === 'memoryMiB') {
    return `${value} MiB`;
  }

  if (key === 'runTimeoutSeconds' || key === 'containerIdleTtlSeconds') {
    return `${value} seconds`;
  }

  return String(value);
}

function formatNullable(value: string | null | undefined): string {
  return cleanString(value) ?? 'Not set';
}

function formatBoolean(value: boolean | null | undefined): string {
  if (value === undefined || value === null) {
    return 'Unknown';
  }

  return value ? 'Yes' : 'No';
}

function formatDateTimeOrEmpty(value: string | null | undefined): string {
  return value === undefined || value === null ? 'Not set' : formatDateTime(value);
}

function formatDateTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date);
}

function cleanString(value: string | undefined | null): string | undefined {
  const trimmedValue = value?.trim();
  return trimmedValue === undefined || trimmedValue.length === 0 ? undefined : trimmedValue;
}

function toNormalizedError(error: unknown): NormalizedApiError {
  if (isApiClientError(error)) {
    return error.normalized;
  }

  if (error instanceof Error) {
    return {
      code: 'client_error',
      message: error.message,
      phase: null,
      retryable: false,
      status: null,
    };
  }

  return {
    code: 'client_error',
    message: 'Unexpected client error',
    phase: null,
    retryable: false,
    status: null,
  };
}
