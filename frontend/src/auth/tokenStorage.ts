export type TokenStorageMode = 'session' | 'local';

export interface StoredToken {
  readonly token: string;
  readonly mode: TokenStorageMode;
}

const TOKEN_STORAGE_KEY = 'piCloud.apiToken';

export function loadStoredToken(): StoredToken | null {
  const localToken = readToken(globalThis.localStorage);
  if (localToken !== null) {
    return { token: localToken, mode: 'local' };
  }

  const sessionToken = readToken(globalThis.sessionStorage);
  if (sessionToken !== null) {
    return { token: sessionToken, mode: 'session' };
  }

  return null;
}

export function storeToken(token: string, rememberDevice: boolean): StoredToken {
  const trimmedToken = token.trim();
  forgetStoredToken();

  if (rememberDevice) {
    globalThis.localStorage.setItem(TOKEN_STORAGE_KEY, trimmedToken);
    return { token: trimmedToken, mode: 'local' };
  }

  globalThis.sessionStorage.setItem(TOKEN_STORAGE_KEY, trimmedToken);
  return { token: trimmedToken, mode: 'session' };
}

export function forgetStoredToken(): void {
  globalThis.localStorage.removeItem(TOKEN_STORAGE_KEY);
  globalThis.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
}

function readToken(storage: Storage): string | null {
  const value = storage.getItem(TOKEN_STORAGE_KEY);
  if (value === null || value.trim().length === 0) {
    return null;
  }

  return value;
}
