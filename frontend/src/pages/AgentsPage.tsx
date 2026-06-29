import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { createApiClient, isApiClientError, type Agent, type NormalizedApiError, type RunSummary } from '../api/client';
import { useAuth } from '../auth/AuthProvider';

export function AgentsPage() {
  const { token, storageMode } = useAuth();
  const apiClient = useMemo(() => createApiClient({ token }), [token]);
  const agentsQuery = useQuery({
    queryKey: ['agents'],
    queryFn: ({ signal }) => apiClient.listAgents(signal),
  });

  return (
    <section className="card agents-page">
      <div className="page-title-row">
        <div>
          <p className="eyebrow">Agents</p>
          <h1>Agents</h1>
          <p>
            Connected with a token stored in {storageMode === 'local' ? 'local storage' : 'session storage'}.
          </p>
        </div>
        <Link className="button-link" to="/agents/new">
          New agent
        </Link>
      </div>

      <AgentsListContent
        agents={agentsQuery.data}
        error={agentsQuery.isError ? toNormalizedError(agentsQuery.error) : null}
        isLoading={agentsQuery.isLoading}
      />
    </section>
  );
}

export function AgentsListContent({
  agents,
  error,
  isLoading,
}: {
  readonly agents?: readonly Agent[];
  readonly error: NormalizedApiError | null;
  readonly isLoading: boolean;
}) {
  if (isLoading) {
    return (
      <div className="state-panel" aria-live="polite">
        <strong>Loading agents…</strong>
        <p>Fetching the current agent list from the control plane.</p>
      </div>
    );
  }

  if (error !== null) {
    return (
      <div className="notice error-notice" role="alert">
        <strong>{error.message}</strong>
        <span>
          {' '}
          Code: {error.code}
          {error.status === null ? '' : ` · HTTP ${error.status}`}
        </span>
      </div>
    );
  }

  if (agents === undefined || agents.length === 0) {
    return (
      <div className="state-panel empty-state">
        <strong>No agents yet.</strong>
        <p>Create an agent to start a durable Pi work session for a repository.</p>
        <Link className="button-link" to="/agents/new">
          Create your first agent
        </Link>
      </div>
    );
  }

  return (
    <div className="agents-list" aria-label="Agents list">
      {agents.map((agent) => (
        <article className="agent-card" key={agent.id}>
          <div className="agent-card-header">
            <div>
              <h2>
                <Link to={`/agents/${encodeURIComponent(agent.id)}`}>{agent.name ?? agent.id}</Link>
              </h2>
              {agent.name ? <code>{agent.id}</code> : null}
            </div>
            <div className="badge-group">
              <StatusBadge label={agent.worker.state} tone={workerTone(agent.worker.state)} />
              <StatusBadge label={agent.latestRun?.status ?? 'no run'} tone={runTone(agent.latestRun?.status)} />
            </div>
          </div>

          <dl className="metadata-grid">
            <div>
              <dt>Repo</dt>
              <dd>
                <a href={agent.repo.url} rel="noreferrer" target="_blank">
                  {agent.repo.url}
                </a>
              </dd>
            </div>
            <div>
              <dt>Branch</dt>
              <dd>{agent.branch?.name ?? agent.repo.resolvedStartingRef ?? agent.repo.startingRef ?? 'Pending'}</dd>
            </div>
            <div>
              <dt>Model</dt>
              <dd>{agent.model}</dd>
            </div>
            <div>
              <dt>Worker state</dt>
              <dd>{agent.worker.state}</dd>
            </div>
            <div>
              <dt>Latest run</dt>
              <dd>{agent.latestRun?.status ?? 'No run'}</dd>
            </div>
            <div>
              <dt>Updated</dt>
              <dd>{formatDateTime(agent.updatedAt)}</dd>
            </div>
          </dl>
        </article>
      ))}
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
