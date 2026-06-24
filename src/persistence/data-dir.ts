import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface AgentDataPaths {
  readonly root: string;
  readonly sessions: string;
  readonly control: string;
  readonly controlRuns: string;
}

export async function ensureDataDirectory(dataDir: string): Promise<void> {
  assertAbsoluteDataDirectory(dataDir);

  await fsp.mkdir(dataDir, { recursive: true });
  await fsp.mkdir(path.join(dataDir, 'agents'), { recursive: true });
}

export function ensureDataDirectorySync(dataDir: string): void {
  assertAbsoluteDataDirectory(dataDir);

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'agents'), { recursive: true });
}

export async function ensureAgentDataDirectory(dataDir: string, agentId: string): Promise<AgentDataPaths> {
  const paths = agentDataPaths(dataDir, agentId);

  await fsp.mkdir(paths.sessions, { recursive: true });
  await fsp.mkdir(paths.controlRuns, { recursive: true });

  return paths;
}

export function ensureAgentDataDirectorySync(dataDir: string, agentId: string): AgentDataPaths {
  const paths = agentDataPaths(dataDir, agentId);

  fs.mkdirSync(paths.sessions, { recursive: true });
  fs.mkdirSync(paths.controlRuns, { recursive: true });

  return paths;
}

export async function deleteAgentDataDirectory(dataDir: string, agentId: string): Promise<void> {
  await fsp.rm(agentDataDirectory(dataDir, agentId), { recursive: true, force: true });
}

export function agentDataDirectory(dataDir: string, agentId: string): string {
  return agentDataPaths(dataDir, agentId).root;
}

export function agentDataPaths(dataDir: string, agentId: string): AgentDataPaths {
  assertAbsoluteDataDirectory(dataDir);
  assertSafeAgentIdSegment(agentId);

  const root = path.join(dataDir, 'agents', agentId);
  const control = path.join(root, 'control');

  return {
    root,
    sessions: path.join(root, 'sessions'),
    control,
    controlRuns: path.join(control, 'runs'),
  };
}

function assertAbsoluteDataDirectory(dataDir: string): void {
  if (!path.isAbsolute(dataDir)) {
    throw new Error(`Data directory must be absolute: ${dataDir}`);
  }
}

function assertSafeAgentIdSegment(agentId: string): void {
  if (agentId.length === 0 || agentId.includes('/') || agentId.includes('\\') || agentId === '.' || agentId === '..') {
    throw new Error(`Agent ID is not a safe path segment: ${agentId}`);
  }
}
