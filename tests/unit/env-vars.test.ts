import { describe, expect, it } from 'vitest';

import { EnvVarCipher, EnvVarValidationError, assertValidEnvVarName } from '../../src/secrets/index.js';

describe('Agent env var secrets', () => {
  it('encrypts and decrypts env var values with AES-256-GCM', () => {
    const cipher = new EnvVarCipher('test-encryption-key-material-32-bytes-minimum');
    const context = { agentId: 'agent-example', name: 'GITHUB_TOKEN' };

    const first = cipher.encrypt('github-secret-value', context);
    const second = cipher.encrypt('github-secret-value', context);

    expect(first.algorithm).toBe('aes-256-gcm');
    expect(cipher.decrypt(first, context)).toBe('github-secret-value');
    expect(cipher.decrypt(second, context)).toBe('github-secret-value');
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.ciphertext).not.toBe(second.ciphertext);
  });

  it('binds encrypted values to the Agent/env-var context', () => {
    const cipher = new EnvVarCipher('test-encryption-key-material-32-bytes-minimum');
    const encrypted = cipher.encrypt('github-secret-value', { agentId: 'agent-one', name: 'GITHUB_TOKEN' });

    expect(() => cipher.decrypt(encrypted, { agentId: 'agent-two', name: 'GITHUB_TOKEN' })).toThrow();
  });

  it('rejects invalid and reserved env var names', () => {
    for (const name of ['1BAD', 'BAD-NAME', '', 'PI_CLOUD_API_TOKEN', 'GIT_ASKPASS', 'GIT_TERMINAL_PROMPT']) {
      expect(() => assertValidEnvVarName(name), name).toThrow(EnvVarValidationError);
    }

    expect(() => assertValidEnvVarName('GITHUB_TOKEN')).not.toThrow();
    expect(() => assertValidEnvVarName('_PI_CLOUD_USER_VAR')).not.toThrow();
  });
});
