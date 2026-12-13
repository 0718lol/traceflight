import { createHash } from 'node:crypto';

const SENSITIVE_HEADER_KEYS = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'api-key',
  'cookie',
  'set-cookie',
  'proxy-authorization',
]);

interface RedactionRule {
  pattern: RegExp;
  replacement: string;
}

const TEXT_REDACTION_RULES: readonly RedactionRule[] = [
  // OpenAI / Anthropic / GitHub / Google / JWT secrets
  { pattern: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, replacement: '[REDACTED_ANTHROPIC_KEY]' },
  { pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[REDACTED_GOOGLE_KEY]' },
  { pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, replacement: 'Bearer [REDACTED_TOKEN]' },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  // Email PII
  {
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    replacement: '[REDACTED_EMAIL]',
  },
];

export function redactText(input: string): string {
  let result = input;
  for (const rule of TEXT_REDACTION_RULES) {
    result = result.replace(rule.pattern, rule.replacement);
  }
  return result;
}

export function redactHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(headers)) {
    if (rawVal === undefined) continue;
    const key = rawKey.toLowerCase();
    const val = Array.isArray(rawVal) ? rawVal.join(', ') : rawVal;
    if (SENSITIVE_HEADER_KEYS.has(key)) {
      safe[key] = '[REDACTED_HEADER]';
    } else {
      safe[key] = redactText(val);
    }
  }
  return safe;
}

export function truncateBinaryPayload(input: string): string {
  // Replace inline data:image|audio|application/...;base64,... blobs with deterministic SHA-256 digest
  const dataUriRe = /data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=\s]{256,})/gi;
  let out = input.replace(dataUriRe, (_match, mime: string, b64: string) => {
    const clean = b64.replace(/\s+/g, '');
    const approxBytes = Math.floor((clean.length * 3) / 4);
    const hash = createHash('sha256').update(clean).digest('hex').slice(0, 12);
    return `[TRUNCATED_BINARY mime=${mime} bytes=${approxBytes} sha256=${hash}]`;
  });

  // Also guard raw standalone base64 blobs (> 8KB) inside JSON fields
  if (out.length > 8192 && /^[A-Za-z0-9+/=\r\n]+$/.test(out)) {
    const approxBytes = Math.floor((out.length * 3) / 4);
    const hash = createHash('sha256').update(out).digest('hex').slice(0, 12);
    out = `[TRUNCATED_BASE64 bytes=${approxBytes} sha256=${hash}]`;
  }
  return out;
}

export function sanitizeForStorage<T>(value: T): T {
  if (typeof value === 'string') {
    return truncateBinaryPayload(redactText(value)) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeForStorage(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(api[_-]?key|secret|password|token|authorization)$/i.test(k)) {
        out[k] = '[REDACTED_SECRET]';
      } else {
        out[k] = sanitizeForStorage(v);
      }
    }
    return out as T;
  }
  return value;
}

export function redactUnknown<T>(value: T): T {
  if (typeof value === 'string') {
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item)) as T;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(api[_-]?key|secret|password|token|authorization)$/i.test(k)) {
        out[k] = '[REDACTED_SECRET]';
      } else {
        out[k] = redactUnknown(v);
      }
    }
    return out as T;
  }
  return value;
}
