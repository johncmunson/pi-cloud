import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadConfig } from '../../src/config/index.js';
import { createLogger } from '../../src/logging/index.js';
import { createStubRunOrchestrator } from '../../src/orchestration/index.js';
import { startServer, type RunningServer } from '../../src/server.js';

const execFileAsync = promisify(execFile);
const API_TOKEN = 'dev-api-token-123';
const FRONTEND_PUBLIC_DIR = path.resolve(process.cwd(), 'dist', 'public');

interface EmittedAsset {
  readonly requestPath: string;
  readonly absolutePath: string;
}

function envForDataDir(dataDir: string): Record<string, string | undefined> {
  return {
    NODE_ENV: 'production',
    PI_CLOUD_API_TOKEN: API_TOKEN,
    PI_CLOUD_ENCRYPTION_KEY: 'x'.repeat(32),
    PI_CLOUD_DATA_DIR: dataDir,
    PI_CLOUD_HOST: '127.0.0.1',
    PI_CLOUD_PORT: '0',
    PI_CLOUD_LOG_LEVEL: 'silent',
  };
}

describe('production frontend static assets and SPA fallback', () => {
  let dataDir: string;
  let server: RunningServer;
  let emittedAsset: EmittedAsset;

  beforeAll(async () => {
    await execFileAsync('pnpm', ['build:client'], { cwd: process.cwd() });
    emittedAsset = await findEmittedFrontendAsset();

    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-cloud-static-assets-'));
    const config = loadConfig(envForDataDir(dataDir));
    const logger = createLogger({ level: 'silent' });
    server = await startServer(config, logger, {
      createOrchestrator: ({ persistence }) => createStubRunOrchestrator({ repositories: persistence.repositories, logger }),
      frontendPublicDir: FRONTEND_PUBLIC_DIR,
      reconcileWorkers: false,
    });
  }, 60_000);

  afterAll(async () => {
    await server?.close();
    if (dataDir !== undefined) {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  it('preserves the existing public health response', async () => {
    const response = await fetch(`${server.url}/healthz`);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('does not return the frontend shell for missing API routes', async () => {
    const response = await fetch(`${server.url}/v1/does-not-exist`, {
      headers: { authorization: `Bearer ${API_TOKEN}` },
    });
    const body = await response.text();

    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(body).not.toContain('<div id="root"></div>');
    expect(JSON.parse(body)).toEqual({ code: 'not_found', message: 'Route not found', retryable: false });
  });

  it.each(['/agents', '/agents/new'])('returns the frontend entrypoint for %s', async (frontendPath) => {
    const response = await fetch(`${server.url}${frontendPath}`);
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(body).toContain('<div id="root"></div>');
    expect(body).toContain('/assets/');
  });

  it('serves emitted frontend assets with a static-file response', async () => {
    const expectedAsset = await fs.readFile(emittedAsset.absolutePath);
    const response = await fetch(`${server.url}${emittedAsset.requestPath}`);
    const body = Buffer.from(await response.arrayBuffer());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toMatch(expectedContentTypePattern(emittedAsset.requestPath));
    expect(response.headers.get('etag')).toBeTruthy();
    expect(response.headers.get('last-modified')).toBeTruthy();
    expect(body).toEqual(expectedAsset);
  });
});

async function findEmittedFrontendAsset(): Promise<EmittedAsset> {
  const assetsDir = path.join(FRONTEND_PUBLIC_DIR, 'assets');
  const assetNames = await fs.readdir(assetsDir);
  const assetName = assetNames.find((name) => name.endsWith('.js')) ?? assetNames.find((name) => name.endsWith('.css'));

  if (assetName === undefined) {
    throw new Error(`No emitted frontend JavaScript or CSS asset found in ${assetsDir}`);
  }

  return {
    requestPath: `/assets/${assetName}`,
    absolutePath: path.join(assetsDir, assetName),
  };
}

function expectedContentTypePattern(assetPath: string): RegExp {
  if (assetPath.endsWith('.css')) {
    return /^text\/css\b/;
  }

  return /^(?:text|application)\/javascript\b/;
}
