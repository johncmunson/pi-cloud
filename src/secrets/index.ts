export {
  EnvVarCipher,
  EnvVarValidationError,
  assertValidEnvVarName,
  safeEqualEnvVarName,
  validateEnvVarName,
  type EncryptedEnvVarValue,
  type EnvVarEncryptionContext,
} from './env-vars.js';

export interface SecretsBoundary {
  readonly module: 'secrets';
  readonly encryptedAgentEnvVars: true;
}

export function createSecretsBoundary(): SecretsBoundary {
  return { module: 'secrets', encryptedAgentEnvVars: true };
}
