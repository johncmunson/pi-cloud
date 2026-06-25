import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { createLogger } from '../../src/logging/index.js';
import { startServer } from '../../src/server.js';

function envForDataDir(dataDir: string): Record<string, string | undefined> {
  return {
    PI_CLOUD_API_TOKEN: 'dev-api-token-123',
    PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
    PI_CLOUD_DATA_DIR: dataDir,
    PI_CLOUD_HOST: '127.0.0.1',
    PI_CLOUD_PORT: '0',
    PI_CLOUD_LOG_LEVEL: 'silent',
  };
}

describe('control plane HTTP server', () => {
  it('starts with a temporary data directory and serves unauthenticated /healthz', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-health-'));
    const config = loadConfig(envForDataDir(dataDir));
    const logger = createLogger({ level: 'silent' });
    const runningServer = await startServer(config, logger);

    try {
      const response = await fetch(`${runningServer.url}/healthz`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'ok' });
    } finally {
      await runningServer.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('/v1 routes require bearer authentication', async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-v1-'));
    const config = loadConfig(envForDataDir(dataDir));
    const logger = createLogger({ level: 'silent' });
    const runningServer = await startServer(config, logger);

    try {
      const response = await fetch(`${runningServer.url}/v1/agents`);
      expect(response.status).toBe(401);
      expect(response.headers.get('www-authenticate')).toBe('Bearer');
      expect(await response.json()).toEqual({ code: 'unauthorized', message: 'Missing or invalid bearer token', retryable: false });
    } finally {
      await runningServer.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});
