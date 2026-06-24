import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_ENV_VAR_NAMES = new Set(['GIT_ASKPASS', 'GIT_TERMINAL_PROMPT']);
const ENCRYPTION_ALGORITHM = 'aes-256-gcm';
const KEY_INFO = 'pi-cloud:agent-env-vars:v1';
const KEY_SALT = 'pi-cloud:secrets';
const GCM_NONCE_BYTES = 12;
const GCM_AUTH_TAG_BYTES = 16;

export interface EncryptedEnvVarValue {
  readonly algorithm: typeof ENCRYPTION_ALGORITHM;
  readonly keyVersion: 1;
  readonly nonce: string;
  readonly ciphertext: string;
  readonly authTag: string;
}

export interface EnvVarEncryptionContext {
  readonly agentId: string;
  readonly name: string;
}

export class EnvVarValidationError extends Error {
  readonly nameValue: string;

  constructor(nameValue: string, message: string) {
    super(message);
    this.name = 'EnvVarValidationError';
    this.nameValue = nameValue;
  }
}

export class EnvVarCipher {
  private readonly key: Buffer;

  constructor(keyMaterial: string) {
    if (keyMaterial.trim().length < 32) {
      throw new Error('PI_CLOUD_ENCRYPTION_KEY key material must be at least 32 characters');
    }

    this.key = Buffer.from(hkdfSync('sha256', Buffer.from(keyMaterial), KEY_SALT, KEY_INFO, 32));
  }

  encrypt(plaintext: string, context: EnvVarEncryptionContext): EncryptedEnvVarValue {
    assertValidEnvVarName(context.name);

    const nonce = randomBytes(GCM_NONCE_BYTES);
    const cipher = createCipheriv(ENCRYPTION_ALGORITHM, this.key, nonce, { authTagLength: GCM_AUTH_TAG_BYTES });
    cipher.setAAD(encryptionAad(context));

    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return {
      algorithm: ENCRYPTION_ALGORITHM,
      keyVersion: 1,
      nonce: nonce.toString('base64url'),
      ciphertext: ciphertext.toString('base64url'),
      authTag: authTag.toString('base64url'),
    };
  }

  decrypt(encrypted: EncryptedEnvVarValue, context: EnvVarEncryptionContext): string {
    assertValidEnvVarName(context.name);

    if (encrypted.algorithm !== ENCRYPTION_ALGORITHM) {
      throw new Error(`Unsupported env var encryption algorithm: ${encrypted.algorithm}`);
    }

    if (encrypted.keyVersion !== 1) {
      throw new Error(`Unsupported env var encryption key version: ${encrypted.keyVersion}`);
    }

    const nonce = Buffer.from(encrypted.nonce, 'base64url');
    const ciphertext = Buffer.from(encrypted.ciphertext, 'base64url');
    const authTag = Buffer.from(encrypted.authTag, 'base64url');

    if (nonce.length !== GCM_NONCE_BYTES) {
      throw new Error('Invalid env var ciphertext nonce length');
    }

    if (authTag.length !== GCM_AUTH_TAG_BYTES) {
      throw new Error('Invalid env var ciphertext auth tag length');
    }

    const decipher = createDecipheriv(ENCRYPTION_ALGORITHM, this.key, nonce, { authTagLength: GCM_AUTH_TAG_BYTES });
    decipher.setAAD(encryptionAad(context));
    decipher.setAuthTag(authTag);

    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  }
}

export function assertValidEnvVarName(name: string): void {
  const error = validateEnvVarName(name);
  if (error !== undefined) {
    throw new EnvVarValidationError(name, error);
  }
}

export function validateEnvVarName(name: string): string | undefined {
  if (!ENV_VAR_NAME_PATTERN.test(name)) {
    return `Invalid environment variable name: ${name}`;
  }

  if (name.startsWith('PI_CLOUD_')) {
    return `Environment variable name is reserved for Pi Cloud: ${name}`;
  }

  if (RESERVED_ENV_VAR_NAMES.has(name)) {
    return `Environment variable name is reserved for Git runtime configuration: ${name}`;
  }

  return undefined;
}

export function safeEqualEnvVarName(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return timingSafeEqual(leftBuffer, rightBuffer);
}

function encryptionAad(context: EnvVarEncryptionContext): Buffer {
  return Buffer.from(`agent-env-var\0${context.agentId}\0${context.name}\0v1`, 'utf8');
}
