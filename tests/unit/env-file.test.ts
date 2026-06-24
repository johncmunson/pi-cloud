import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadEnvFile, parseEnvFile } from '../../src/config/env-file.js';

describe('env file loading', () => {
  it('loads .env-style assignments without overriding existing environment values', async () => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-env-file-'));
    const envPath = path.join(tempDir, '.env');
    const env: Record<string, string | undefined> = { EXISTING: 'from-shell' };

    try {
      await fs.writeFile(
        envPath,
        `# comment\nPI_CLOUD_API_TOKEN=from-file\nexport PI_CLOUD_ENCRYPTION_KEY="quoted\\nkey"\nEXISTING=from-file\nJSON_VALUE={"OPENAI_API_KEY":"sk-test"}\nUNQUOTED=value # trailing comment\n`,
      );

      const result = loadEnvFile(envPath, env);

      expect(result).toEqual({
        path: envPath,
        loaded: true,
        keys: ['PI_CLOUD_API_TOKEN', 'PI_CLOUD_ENCRYPTION_KEY', 'JSON_VALUE', 'UNQUOTED'],
      });
      expect(env.PI_CLOUD_API_TOKEN).toBe('from-file');
      expect(env.PI_CLOUD_ENCRYPTION_KEY).toBe('quoted\nkey');
      expect(env.EXISTING).toBe('from-shell');
      expect(env.JSON_VALUE).toBe('{"OPENAI_API_KEY":"sk-test"}');
      expect(env.UNQUOTED).toBe('value');
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });

  it('returns loaded=false for missing env files', () => {
    const result = loadEnvFile('/tmp/pi-cloud-env-file-does-not-exist', {});
    expect(result).toEqual({ path: '/tmp/pi-cloud-env-file-does-not-exist', loaded: false, keys: [] });
  });

  it('rejects invalid syntax with a useful location', () => {
    expect(() => parseEnvFile('not an assignment', 'example.env')).toThrow('example.env:1');
  });
});
