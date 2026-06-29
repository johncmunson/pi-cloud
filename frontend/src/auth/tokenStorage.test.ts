import { beforeEach, describe, expect, it } from 'vitest';
import { forgetStoredToken, loadStoredToken, storeToken } from './tokenStorage';

class MemoryStorage implements Storage {
  private readonly items = new Map<string, string>();

  get length(): number {
    return this.items.size;
  }

  clear(): void {
    this.items.clear();
  }

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.items.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.items.delete(key);
  }

  setItem(key: string, value: string): void {
    this.items.set(key, value);
  }
}

describe('token storage', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'localStorage', { value: new MemoryStorage(), configurable: true });
    Object.defineProperty(globalThis, 'sessionStorage', { value: new MemoryStorage(), configurable: true });
  });

  it('stores tokens in sessionStorage by default', () => {
    expect(storeToken(' session-token ', false)).toEqual({ token: 'session-token', mode: 'session' });

    expect(loadStoredToken()).toEqual({ token: 'session-token', mode: 'session' });
    expect(globalThis.localStorage.length).toBe(0);
  });

  it('stores remembered tokens in localStorage', () => {
    expect(storeToken('local-token', true)).toEqual({ token: 'local-token', mode: 'local' });

    expect(loadStoredToken()).toEqual({ token: 'local-token', mode: 'local' });
    expect(globalThis.sessionStorage.length).toBe(0);
  });

  it('forgets tokens from both storage locations', () => {
    storeToken('session-token', false);
    globalThis.localStorage.setItem('piCloud.apiToken', 'local-token');

    forgetStoredToken();

    expect(loadStoredToken()).toBeNull();
    expect(globalThis.localStorage.length).toBe(0);
    expect(globalThis.sessionStorage.length).toBe(0);
  });
});
