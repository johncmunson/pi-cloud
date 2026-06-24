import { randomBytes } from 'node:crypto';

export type PiCloudIdPrefix = 'agent' | 'run';

const ID_RANDOM_BYTES = 16;
const URL_SAFE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function generateAgentId(): string {
  return generatePrefixedId('agent');
}

export function generateRunId(): string {
  return generatePrefixedId('run');
}

export function generatePrefixedId(prefix: PiCloudIdPrefix): string {
  return `${prefix}-${randomBytes(ID_RANDOM_BYTES).toString('base64url')}`;
}

export function isPiCloudId(value: string, prefix: PiCloudIdPrefix): boolean {
  const expectedPrefix = `${prefix}-`;
  if (!value.startsWith(expectedPrefix)) {
    return false;
  }

  const suffix = value.slice(expectedPrefix.length);
  return suffix.length > 0 && URL_SAFE_ID_PATTERN.test(suffix);
}
