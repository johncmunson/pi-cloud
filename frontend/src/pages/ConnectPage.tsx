import { useMemo, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { ApiClientError, createApiClient, isApiClientError, type NormalizedApiError } from '../api/client';
import { useAuth } from '../auth/AuthProvider';

export function ConnectPage() {
  const { isAuthenticated, storageMode, validateAndStoreToken } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [token, setToken] = useState('');
  const [rememberDevice, setRememberDevice] = useState(false);
  const [validationError, setValidationError] = useState<NormalizedApiError | null>(null);
  const [isValidating, setIsValidating] = useState(false);

  const healthQuery = useQuery({
    queryKey: ['healthz'],
    queryFn: ({ signal }) => createApiClient().getHealth(signal),
    retry: 1,
  });

  const redirectTo = useMemo(() => getRedirectPath(location.state), [location.state]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setValidationError(null);
    setIsValidating(true);

    try {
      await validateAndStoreToken(token, rememberDevice);
      navigate(redirectTo, { replace: true });
    } catch (error) {
      setValidationError(toNormalizedError(error));
    } finally {
      setIsValidating(false);
    }
  };

  return (
    <section className="card hero-card">
      <p className="eyebrow">Connection</p>
      <h1>Connect to Pi Cloud</h1>
      <p>
        Enter the static API bearer token configured for this self-hosted control plane. Tokens are kept in
        session storage unless you choose to remember this device.
      </p>

      <div className="status-panel" aria-live="polite">
        <span className="status-label">API health</span>
        {healthQuery.isLoading ? <strong>Checking…</strong> : null}
        {healthQuery.data ? <strong className="status-ok">{healthQuery.data.status}</strong> : null}
        {healthQuery.isError ? <strong className="status-error">Unavailable</strong> : null}
        {healthQuery.isError ? <small>{toNormalizedError(healthQuery.error).message}</small> : null}
      </div>

      {isAuthenticated ? (
        <div className="notice success-notice">
          <strong>Token connected.</strong>
          <span> Stored in {storageMode === 'local' ? 'local storage' : 'session storage'}.</span>{' '}
          <Link to="/agents">Go to agents</Link>
        </div>
      ) : null}

      <form className="connect-form" onSubmit={handleSubmit}>
        <label htmlFor="api-token">API token</label>
        <input
          id="api-token"
          name="api-token"
          type="password"
          autoComplete="current-password"
          placeholder="pi-cloud token"
          value={token}
          onChange={(event) => setToken(event.target.value)}
        />

        <label className="checkbox-label" htmlFor="remember-device">
          <input
            id="remember-device"
            name="remember-device"
            type="checkbox"
            checked={rememberDevice}
            onChange={(event) => setRememberDevice(event.target.checked)}
          />
          Remember this device with localStorage
        </label>

        {validationError ? (
          <div className="notice error-notice" role="alert">
            <strong>{validationError.message}</strong>
            <span>
              {' '}
              Code: {validationError.code}
              {validationError.status === null ? '' : ` · HTTP ${validationError.status}`}
            </span>
          </div>
        ) : null}

        <button type="submit" disabled={isValidating}>
          {isValidating ? 'Validating…' : 'Validate token'}
        </button>
      </form>
    </section>
  );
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

function getRedirectPath(state: unknown): string {
  if (
    typeof state === 'object' &&
    state !== null &&
    'from' in state &&
    typeof state.from === 'object' &&
    state.from !== null &&
    'pathname' in state.from &&
    typeof state.from.pathname === 'string'
  ) {
    return state.from.pathname;
  }

  return '/agents';
}
