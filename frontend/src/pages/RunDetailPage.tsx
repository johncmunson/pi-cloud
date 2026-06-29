import { useCallback, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Link, useParams } from 'react-router-dom';
import {
  createApiClient,
  isApiClientError,
  type NormalizedApiError,
  type Run,
  type RunSummary,
} from '../api/client';
import { useAuth } from '../auth/AuthProvider';
import { useRunStream, type RunStreamState } from '../hooks/useRunStream';

const ACTIVE_RUN_STATUSES = new Set<Run['status']>(['CREATING', 'RUNNING']);
const TERMINAL_RUN_STATUSES = new Set<Run['status']>(['FINISHED', 'ERROR', 'CANCELLED']);
const KNOWN_RESULT_FIELDS = new Set([
  'status',
  'noChanges',
  'branch',
  'commit',
  'push',
  'finalAssistantText',
  'error',
  'gitUncertainty',
]);

export function RunDetailPage() {
  const { agentId: routeAgentId, runId: routeRunId } = useParams();
  const agentId = routeAgentId ?? '';
  const runId = routeRunId ?? '';
  const { token } = useAuth();
  const queryClient = useQueryClient();
  const apiClient = useMemo(() => createApiClient({ token }), [token]);
  const [cancelError, setCancelError] = useState<NormalizedApiError | null>(null);

  const runQuery = useQuery({
    queryKey: ['agents', agentId, 'runs', runId],
    queryFn: ({ signal }) => apiClient.getRun(agentId, runId, signal),
    enabled: agentId.length > 0 && runId.length > 0,
  });

  const invalidateDetailQueries = useCallback(
    async () => invalidateRunDetailQueries(queryClient, agentId, runId),
    [agentId, queryClient, runId],
  );

  const cancelMutation = useMutation({
    mutationFn: () => apiClient.cancelRun(agentId, runId),
    onSuccess: async (response) => {
      setCancelError(null);
      queryClient.setQueryData(['agents', agentId, 'runs', runId], response.run);
      await invalidateDetailQueries();
    },
    onError: (error) => {
      setCancelError(toNormalizedError(error));
    },
  });

  const runStream = useRunStream({
    agentId,
    runId,
    token,
    enabled: runQuery.data !== undefined && isRunActive(runQuery.data),
    onComplete: invalidateDetailQueries,
  });

  return (
    <RunDetailContent
      agentId={agentId}
      cancelError={cancelError}
      isCancelling={cancelMutation.isPending}
      isLoading={runQuery.isLoading}
      run={mergeRunWithStream(runQuery.data, runStream)}
      runError={runQuery.isError ? toNormalizedError(runQuery.error) : null}
      runId={runId}
      runStream={runStream}
      onCancelRun={() => cancelMutation.mutate()}
    />
  );
}

export function RunDetailContent({
  agentId,
  cancelError,
  isCancelling,
  isLoading,
  run,
  runError,
  runId,
  runStream,
  onCancelRun,
}: {
  readonly agentId: string;
  readonly cancelError: NormalizedApiError | null;
  readonly isCancelling: boolean;
  readonly isLoading: boolean;
  readonly run?: Run;
  readonly runError: NormalizedApiError | null;
  readonly runId: string;
  readonly runStream?: RunStreamState;
  readonly onCancelRun: () => void;
}) {
  if (isLoading) {
    return (
      <section className="card">
        <p className="eyebrow">Run detail</p>
        <div className="state-panel" aria-live="polite">
          <strong>Loading run…</strong>
          <p>Fetching the latest persisted run snapshot.</p>
        </div>
      </section>
    );
  }

  if (runError !== null) {
    return (
      <section className="card">
        <div className="page-title-row">
          <div>
            <p className="eyebrow">Run detail</p>
            <h1>Run unavailable</h1>
          </div>
          <Link to={`/agents/${encodeURIComponent(agentId)}`}>Back to agent</Link>
        </div>
        <ErrorNotice error={runError} />
        <div className="state-panel">
          <strong>Check the run link and access token.</strong>
          <p>Confirm the agent and run IDs are correct, then verify that the connected token can access this run.</p>
          <div className="actions-row">
            <Link to={`/agents/${encodeURIComponent(agentId)}`}>View agent</Link>
            <Link to="/agents">All agents</Link>
          </div>
        </div>
      </section>
    );
  }

  if (run === undefined) {
    return (
      <section className="card">
        <p className="eyebrow">Run detail</p>
        <div className="state-panel">
          <strong>No run metadata is available.</strong>
          <p>
            Try reopening run <code>{runId}</code> from the agent history.
          </p>
          <Link to={`/agents/${encodeURIComponent(agentId)}`}>Back to agent</Link>
        </div>
      </section>
    );
  }

  const statusError = run.error ?? run.result?.error ?? null;
  const finalAssistantText = cleanString(run.result?.finalAssistantText);
  const assistantOutput = [
    ...extractTextCollection(run, run.result, ['assistantOutput', 'assistantText', 'assistantEvents']),
    ...(runStream?.assistantText ?? []),
  ];
  const thinkingEvents = [
    ...extractTextCollection(run, run.result, ['thinkingEvents', 'thinking', 'reasoningEvents', 'reasoning']),
    ...(runStream?.thinkingText ?? []),
  ];
  const toolCalls = [...extractToolCalls(run, run.result), ...(runStream?.toolCalls ?? [])];
  const unknownResultFields = getUnknownResultFields(run.result);
  const canCancel = isRunActive(run);

  return (
    <section className="run-detail-page">
      <div className="card">
        <div className="page-title-row">
          <div>
            <p className="eyebrow">Run detail</p>
            <h1>{run.id}</h1>
            <p>
              Agent <code>{run.agentId}</code> · Updated {formatDateTime(run.updatedAt)}
            </p>
          </div>
          <Link to={`/agents/${encodeURIComponent(run.agentId)}`}>Back to agent</Link>
        </div>

        <div className="badge-group detail-badges">
          <StatusBadge label={run.status} tone={runTone(run.status)} />
          {run.result?.status === undefined ? null : <StatusBadge label={`result ${run.result.status}`} tone={runTone(run.result.status)} />}
          {runStream?.isStreaming ? <StatusBadge label="live" tone="warning" /> : null}
        </div>

        <RunStreamPanel stream={runStream} />

        <section className="detail-section" aria-labelledby="run-status-heading">
          <h2 id="run-status-heading">Current status</h2>
          <dl className="metadata-grid">
            <MetadataItem label="Run ID">{run.id}</MetadataItem>
            <MetadataItem label="Agent ID">{run.agentId}</MetadataItem>
            <MetadataItem label="Status">{run.status}</MetadataItem>
            <MetadataItem label="Created">{formatDateTime(run.createdAt)}</MetadataItem>
            <MetadataItem label="Updated">{formatDateTime(run.updatedAt)}</MetadataItem>
            <MetadataItem label="Started">{formatDateTimeOrEmpty(run.startedAt)}</MetadataItem>
            <MetadataItem label="Finished">{formatDateTimeOrEmpty(run.finishedAt)}</MetadataItem>
            <MetadataItem label="Session path">{formatNullable(run.sessionPath)}</MetadataItem>
          </dl>
        </section>

        <section className="detail-section" aria-labelledby="prompt-heading">
          <h2 id="prompt-heading">Original prompt</h2>
          <pre className="text-block">{run.prompt.text}</pre>
        </section>

        <section className="detail-section" aria-labelledby="timeline-heading">
          <h2 id="timeline-heading">Timeline and phases</h2>
          <RunTimeline run={run} />
        </section>
      </div>

      {canCancel ? (
        <div className="card danger-card">
          <section aria-labelledby="cancel-run-heading">
            <h2 id="cancel-run-heading">Cancel active run</h2>
            <p>Request cancellation for this {run.status.toLowerCase()} run. The run will refresh after the backend accepts the request.</p>
            {cancelError === null ? null : <ErrorNotice error={cancelError} />}
            <div className="actions-row">
              <button className="danger-button" type="button" disabled={isCancelling} aria-label="Cancel active run" onClick={onCancelRun}>
                {isCancelling ? 'Cancelling…' : 'Cancel run'}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      <div className="card">
        <section aria-labelledby="assistant-output-heading">
          <h2 id="assistant-output-heading">Assistant output</h2>
          <TextEventList
            emptyMessage="No persisted or live assistant stream output is available yet. Active runs will append output here as it arrives."
            items={assistantOutput}
          />
        </section>

        <section className="detail-section" aria-labelledby="final-assistant-heading">
          <h2 id="final-assistant-heading">Final assistant text</h2>
          {finalAssistantText === undefined ? <p>Final assistant text is not available yet.</p> : <pre className="text-block">{finalAssistantText}</pre>}
        </section>

        <section className="detail-section" aria-labelledby="thinking-heading">
          <h2 id="thinking-heading">Thinking events</h2>
          <TextEventList emptyMessage="No thinking events are available in the persisted snapshot or live stream." items={thinkingEvents} />
        </section>

        <section className="detail-section" aria-labelledby="tool-calls-heading">
          <h2 id="tool-calls-heading">Tool calls</h2>
          <ToolCallList toolCalls={toolCalls} />
        </section>
      </div>

      <div className="card">
        <section aria-labelledby="result-heading">
          <h2 id="result-heading">Result metadata</h2>
          <RunResultView result={run.result} unknownResultFields={unknownResultFields} />
        </section>

        <section className="detail-section" aria-labelledby="branch-finalization-heading">
          <h2 id="branch-finalization-heading">Branch and finalization details</h2>
          <BranchMetadataView branch={run.branch} label="Run branch" />
          <BranchMetadataView branch={run.result?.branch} label="Result branch" />
        </section>
      </div>

      <div className="card">
        <section aria-labelledby="error-heading">
          <h2 id="error-heading">Structured error metadata</h2>
          <RunErrorView error={statusError} />
        </section>
      </div>
    </section>
  );
}

export function getRunDetailInvalidationKeys(agentId: string, runId: string): readonly (readonly unknown[])[] {
  return [
    ['agents'],
    ['agents', agentId],
    ['agents', agentId, 'runs'],
    ['agents', agentId, 'runs', runId],
  ];
}

export async function invalidateRunDetailQueries(queryClient: Pick<QueryClient, 'invalidateQueries'>, agentId: string, runId: string): Promise<void> {
  await Promise.all(getRunDetailInvalidationKeys(agentId, runId).map((queryKey) => queryClient.invalidateQueries({ queryKey })));
}

export function mergeRunWithStream(run: Run | undefined, stream: RunStreamState): Run | undefined {
  if (run === undefined) {
    return undefined;
  }

  return {
    ...run,
    status: stream.status ?? run.status,
    result: stream.result ?? run.result,
    error: stream.error ?? run.error,
  };
}

export function isRunActive(run: Pick<Run, 'status'> | Pick<RunSummary, 'status'>): boolean {
  return ACTIVE_RUN_STATUSES.has(run.status);
}

export function getUnknownResultFields(result: Run['result']): Record<string, unknown> | null {
  const resultRecord = asRecord(result);
  if (resultRecord === undefined) {
    return null;
  }

  const entries = Object.entries(resultRecord).filter(([key, value]) => !KNOWN_RESULT_FIELDS.has(key) && value !== undefined);
  return entries.length === 0 ? null : Object.fromEntries(entries);
}

function RunStreamPanel({ stream }: { readonly stream?: RunStreamState }) {
  if (stream === undefined) {
    return null;
  }

  const latestStatusEvent = stream.statusEvents.at(-1);

  return (
    <section className="stream-panel" aria-label="Live run stream" aria-live="polite">
      <div>
        <strong>Live stream</strong>
        <p>
          {stream.isStreaming
            ? 'Connected and receiving authenticated Server-Sent Events.'
            : stream.done === null
              ? 'Stream is not currently active for this run.'
              : 'Stream completed and the persisted run snapshot is refreshing.'}
        </p>
      </div>
      {latestStatusEvent === undefined ? null : (
        <p>
          Latest live status: <strong>{latestStatusEvent.status}</strong>
          {latestStatusEvent.phase === undefined || latestStatusEvent.phase === null ? '' : ` · ${latestStatusEvent.phase}`}
          {latestStatusEvent.message === undefined || latestStatusEvent.message === null ? '' : ` · ${latestStatusEvent.message}`}
        </p>
      )}
      {stream.connectionError === null ? null : <ErrorNotice error={stream.connectionError} />}
    </section>
  );
}

function RunTimeline({ run }: { readonly run: Run }) {
  const phases = [
    { label: 'Created', status: 'Queued for creation', value: formatDateTime(run.createdAt) },
    { label: 'Started', status: run.startedAt === null || run.startedAt === undefined ? 'Not started yet' : 'Worker started', value: formatDateTimeOrEmpty(run.startedAt) },
    { label: 'Current', status: run.status, value: formatDateTime(run.updatedAt) },
    {
      label: TERMINAL_RUN_STATUSES.has(run.status) ? 'Terminal' : 'Finalization',
      status: run.finishedAt === null || run.finishedAt === undefined ? 'Pending' : terminalPhaseLabel(run.status),
      value: formatDateTimeOrEmpty(run.finishedAt),
    },
  ];

  const errorPhase = run.error?.phase ?? run.result?.error?.phase ?? null;

  return (
    <ol className="timeline-list">
      {phases.map((phase) => (
        <li key={phase.label}>
          <strong>{phase.label}</strong>
          <span>{phase.status}</span>
          <small>{phase.value}</small>
        </li>
      ))}
      {errorPhase === null ? null : (
        <li>
          <strong>Error phase</strong>
          <span>{errorPhase}</span>
          <small>Reported by structured error metadata</small>
        </li>
      )}
    </ol>
  );
}

function RunResultView({
  result,
  unknownResultFields,
}: {
  readonly result: Run['result'];
  readonly unknownResultFields: Record<string, unknown> | null;
}) {
  if (result === null || result === undefined) {
    return <p>No result metadata is available yet.</p>;
  }

  const pushUrl = cleanString(result.push?.url);

  return (
    <div className="result-metadata">
      <dl className="metadata-grid">
        <MetadataItem label="Result status">{result.status}</MetadataItem>
        <MetadataItem label="No changes">{formatBoolean(result.noChanges)}</MetadataItem>
        <MetadataItem label="Commit SHA">{formatNullable(result.commit?.sha)}</MetadataItem>
        <MetadataItem label="Commit message">{formatNullable(result.commit?.message)}</MetadataItem>
        <MetadataItem label="Push remote">{formatNullable(result.push?.remote)}</MetadataItem>
        <MetadataItem label="Push branch">{formatNullable(result.push?.branch)}</MetadataItem>
        <MetadataItem label="Pushed at">{formatDateTimeOrEmpty(result.push?.pushedAt)}</MetadataItem>
        <MetadataItem label="Push URL">
          {pushUrl === undefined ? (
            'Not set'
          ) : (
            <a href={pushUrl} rel="noreferrer" target="_blank">
              {pushUrl}
            </a>
          )}
        </MetadataItem>
        <MetadataItem label="Git uncertainty">{formatNullable(result.gitUncertainty)}</MetadataItem>
      </dl>
      <BranchMetadataView branch={result.branch} label="Result branch metadata" />
      <JsonDetailsFallback fields={unknownResultFields} />
    </div>
  );
}

function RunErrorView({ error }: { readonly error: Run['error'] }) {
  if (error === null || error === undefined) {
    return <p>No structured run error is present.</p>;
  }

  return (
    <dl className="metadata-grid">
      <MetadataItem label="Code">{error.code}</MetadataItem>
      <MetadataItem label="Message">{error.message}</MetadataItem>
      <MetadataItem label="Phase">{formatNullable(error.phase)}</MetadataItem>
      <MetadataItem label="Retryable">{formatBoolean(error.retryable)}</MetadataItem>
      <MetadataItem label="HTTP status">Not available on persisted run errors</MetadataItem>
    </dl>
  );
}

function TextEventList({ emptyMessage, items }: { readonly emptyMessage: string; readonly items: readonly string[] }) {
  if (items.length === 0) {
    return <p>{emptyMessage}</p>;
  }

  return (
    <div className="event-list">
      {items.map((item, index) => (
        <pre className="text-block" key={`${index}-${item.slice(0, 24)}`}>
          {item}
        </pre>
      ))}
    </div>
  );
}

function ToolCallList({ toolCalls }: { readonly toolCalls: readonly Record<string, unknown>[] }) {
  if (toolCalls.length === 0) {
    return <p>No tool calls are available in this persisted snapshot.</p>;
  }

  return (
    <div className="tool-call-list">
      {toolCalls.map((toolCall, index) => (
        <article className="tool-call-card" key={toolCallKey(toolCall, index)}>
          <dl className="metadata-grid">
            <MetadataItem label="ID">{formatUnknownText(toolCall.id)}</MetadataItem>
            <MetadataItem label="Name">{formatUnknownText(toolCall.name)}</MetadataItem>
            <MetadataItem label="Status">{formatUnknownText(toolCall.status)}</MetadataItem>
          </dl>
          {toolCall.input === undefined ? null : <JsonBlock label="Input" value={toolCall.input} />}
          {toolCall.output === undefined ? null : <JsonBlock label="Output" value={toolCall.output} />}
        </article>
      ))}
    </div>
  );
}

function JsonDetailsFallback({ fields }: { readonly fields: Record<string, unknown> | null }) {
  if (fields === null) {
    return null;
  }

  return (
    <details className="json-fallback">
      <summary>Additional result fields</summary>
      <pre>{JSON.stringify(fields, null, 2)}</pre>
    </details>
  );
}

function JsonBlock({ label, value }: { readonly label: string; readonly value: unknown }) {
  return (
    <div className="json-block">
      <strong>{label}</strong>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </div>
  );
}

function BranchMetadataView({ branch, label }: { readonly branch: Run['branch']; readonly label: string }) {
  if (branch === null || branch === undefined) {
    return <p className="field-help">{label}: not available.</p>;
  }

  return (
    <div className="branch-metadata-block">
      <h3>{label}</h3>
      <dl className="metadata-grid">
        <MetadataItem label="Name">{formatNullable(branch.name)}</MetadataItem>
        <MetadataItem label="Explicit">{formatBoolean(branch.explicit)}</MetadataItem>
        <MetadataItem label="Base commit">{formatNullable(branch.baseCommit)}</MetadataItem>
        <MetadataItem label="Starting ref">{formatNullable(branch.startingRef)}</MetadataItem>
        <MetadataItem label="Resolved starting ref">{formatNullable(branch.resolvedStartingRef)}</MetadataItem>
        <MetadataItem label="Remote exists">{formatBoolean(branch.remoteExists)}</MetadataItem>
        <MetadataItem label="Created">{formatDateTimeOrEmpty(branch.createdAt)}</MetadataItem>
      </dl>
    </div>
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
        {error.retryable === null ? '' : ` · Retryable: ${error.retryable ? 'yes' : 'no'}`}
        {error.status === null ? '' : ` · HTTP ${error.status}`}
      </span>
    </div>
  );
}

function StatusBadge({ label, tone }: { readonly label: string; readonly tone: 'neutral' | 'success' | 'warning' | 'danger' }) {
  return <span className={`status-badge status-badge-${tone}`}>{label}</span>;
}

function runTone(status: Run['status'] | undefined): 'neutral' | 'success' | 'warning' | 'danger' {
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

function terminalPhaseLabel(status: Run['status']): string {
  switch (status) {
    case 'FINISHED':
      return 'Completed successfully';
    case 'ERROR':
      return 'Failed';
    case 'CANCELLED':
      return 'Cancelled';
    case 'CREATING':
    case 'RUNNING':
      return 'Active';
  }
}

function extractTextCollection(run: Run, result: Run['result'], fieldNames: readonly string[]): string[] {
  const values: string[] = [];
  for (const source of [asRecord(run), asRecord(result)]) {
    if (source === undefined) {
      continue;
    }

    for (const fieldName of fieldNames) {
      appendTextValues(source[fieldName], values);
    }
  }

  return values;
}

function appendTextValues(value: unknown, values: string[]): void {
  if (typeof value === 'string') {
    const cleaned = cleanString(value);
    if (cleaned !== undefined) {
      values.push(cleaned);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      appendTextValuesFromEvent(item, values);
    }
    return;
  }

  appendTextValuesFromEvent(value, values);
}

function appendTextValuesFromEvent(value: unknown, values: string[]): void {
  if (typeof value === 'string') {
    appendTextValues(value, values);
    return;
  }

  const record = asRecord(value);
  if (record === undefined) {
    return;
  }

  const text = firstStringField(record, ['text', 'delta', 'content', 'message', 'thinking']);
  if (text !== undefined) {
    values.push(text);
  }
}

function extractToolCalls(run: Run, result: Run['result']): Record<string, unknown>[] {
  const toolCalls: Record<string, unknown>[] = [];
  for (const source of [asRecord(run), asRecord(result)]) {
    if (source === undefined) {
      continue;
    }

    for (const key of ['toolCalls', 'tool_calls', 'tools']) {
      const value = source[key];
      if (Array.isArray(value)) {
        toolCalls.push(...value.map(asRecord).filter((record): record is Record<string, unknown> => record !== undefined));
      }
    }
  }

  return toolCalls;
}

function firstStringField(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const cleaned = cleanString(record[key]);
    if (cleaned !== undefined) {
      return cleaned;
    }
  }

  return undefined;
}

function toolCallKey(toolCall: Record<string, unknown>, index: number): string {
  return `${formatUnknownText(toolCall.id)}-${formatUnknownText(toolCall.name)}-${index}`;
}

function formatUnknownText(value: unknown): string {
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }

  return 'Not set';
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

function cleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }

  const trimmedValue = value.trim();
  return trimmedValue.length === 0 ? undefined : trimmedValue;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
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
