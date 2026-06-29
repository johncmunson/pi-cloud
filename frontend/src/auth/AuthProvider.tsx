import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { createApiClient } from '../api/client';
import { forgetStoredToken, loadStoredToken, storeToken, type TokenStorageMode } from './tokenStorage';

interface AuthContextValue {
  readonly token: string | null;
  readonly storageMode: TokenStorageMode | null;
  readonly isAuthenticated: boolean;
  readonly validateAndStoreToken: (token: string, rememberDevice: boolean) => Promise<void>;
  readonly forgetToken: () => void;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function AuthProvider({ children }: { readonly children: ReactNode }) {
  const queryClient = useQueryClient();
  const [storedToken, setStoredToken] = useState(() => loadStoredToken());

  const validateAndStoreToken = useCallback(async (token: string, rememberDevice: boolean) => {
    const trimmedToken = token.trim();
    if (trimmedToken.length === 0) {
      throw new Error('Enter an API token.');
    }

    await createApiClient({ token: trimmedToken }).listAgents();
    const nextToken = storeToken(trimmedToken, rememberDevice);
    setStoredToken(nextToken);
  }, []);

  const forgetToken = useCallback(() => {
    forgetStoredToken();
    setStoredToken(null);
    queryClient.clear();
  }, [queryClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      token: storedToken?.token ?? null,
      storageMode: storedToken?.mode ?? null,
      isAuthenticated: storedToken !== null,
      validateAndStoreToken,
      forgetToken,
    }),
    [forgetToken, storedToken, validateAndStoreToken],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }

  return context;
}
