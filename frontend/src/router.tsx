import { Link, Navigate, Outlet, createBrowserRouter, useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from './auth/AuthProvider';
import { AgentsPage } from './pages/AgentsPage';
import { ConnectPage } from './pages/ConnectPage';
import { AgentDetailPage } from './pages/AgentDetailPage';
import { NewAgentPage } from './pages/NewAgentPage';
import { RunDetailPage } from './pages/RunDetailPage';

function AppShell() {
  const { isAuthenticated, forgetToken } = useAuth();
  const navigate = useNavigate();

  const handleForgetToken = () => {
    forgetToken();
    navigate('/connect', { replace: true });
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <Link className="brand" to="/agents">
          Pi Cloud
        </Link>
        <nav aria-label="Primary navigation">
          <Link to="/connect">Connect</Link>
          <Link to="/agents">Agents</Link>
          {isAuthenticated ? (
            <button className="link-button" type="button" onClick={handleForgetToken}>
              Forget token
            </button>
          ) : null}
        </nav>
      </header>
      <main>
        <Outlet />
      </main>
    </div>
  );
}

function ProtectedRoute() {
  const { isAuthenticated } = useAuth();
  const location = useLocation();

  if (!isAuthenticated) {
    return <Navigate to="/connect" replace state={{ from: location }} />;
  }

  return (
    <section className="protected-shell" aria-label="Protected area">
      <Outlet />
    </section>
  );
}

export const router = createBrowserRouter([
  {
    path: '/',
    element: <AppShell />,
    children: [
      { index: true, element: <Navigate to="/agents" replace /> },
      { path: 'connect', element: <ConnectPage /> },
      {
        element: <ProtectedRoute />,
        children: [
          { path: 'agents', element: <AgentsPage /> },
          { path: 'agents/new', element: <NewAgentPage /> },
          { path: 'agents/:agentId', element: <AgentDetailPage /> },
          { path: 'agents/:agentId/runs/:runId', element: <RunDetailPage /> },
        ],
      },
    ],
  },
]);
