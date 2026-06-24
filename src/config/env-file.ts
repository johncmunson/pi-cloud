import fs from 'node:fs';

export interface EnvFileLoadResult {
  readonly path: string;
  readonly loaded: boolean;
  readonly keys: readonly string[];
}

type EnvTarget = Record<string, string | undefined>;

export function loadEnvFile(filePath = '.env', env: EnvTarget = process.env): EnvFileLoadResult {
  if (!fs.existsSync(filePath)) {
    return { path: filePath, loaded: false, keys: [] };
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const parsed = parseEnvFile(content, filePath);
  const keys: string[] = [];

  for (const [name, value] of Object.entries(parsed)) {
    if (env[name] !== undefined) {
      continue;
    }

    env[name] = value;
    keys.push(name);
  }

  return { path: filePath, loaded: true, keys };
}

export function parseEnvFile(content: string, filePath = '.env'): Readonly<Record<string, string>> {
  const values: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index] ?? '';
    const trimmed = line.trimStart();

    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trimStart() : trimmed;
    const match = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(withoutExport);
    if (match === null) {
      throw new Error(`${filePath}:${lineNumber}: invalid .env assignment`);
    }

    const name = match[1];
    if (name === undefined) {
      throw new Error(`${filePath}:${lineNumber}: invalid .env assignment`);
    }

    values[name] = parseEnvValue(match[2] ?? '', filePath, lineNumber);
  }

  return values;
}

function parseEnvValue(rawValue: string, filePath: string, lineNumber: number): string {
  const value = rawValue.trimStart();
  if (value.length === 0) {
    return '';
  }

  if (value.startsWith('"')) {
    return unescapeDoubleQuoted(parseQuotedValue(value, '"', filePath, lineNumber));
  }

  if (value.startsWith("'")) {
    return parseQuotedValue(value, "'", filePath, lineNumber);
  }

  return value.replace(/\s+#.*$/, '').trimEnd();
}

function parseQuotedValue(value: string, quote: '"' | "'", filePath: string, lineNumber: number): string {
  let escaped = false;

  for (let index = 1; index < value.length; index += 1) {
    const char = value[index];
    if (quote === '"' && char === '\\' && !escaped) {
      escaped = true;
      continue;
    }

    if (char === quote && !escaped) {
      const trailing = value.slice(index + 1).trim();
      if (trailing.length > 0 && !trailing.startsWith('#')) {
        throw new Error(`${filePath}:${lineNumber}: unexpected characters after quoted .env value`);
      }

      return value.slice(1, index);
    }

    escaped = false;
  }

  throw new Error(`${filePath}:${lineNumber}: unterminated quoted .env value`);
}

function unescapeDoubleQuoted(value: string): string {
  return value.replaceAll(/\\([nrt"\\])/g, (_match, escaped: string) => {
    switch (escaped) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case '"':
        return '"';
      case '\\':
        return '\\';
      default:
        return escaped;
    }
  });
}
