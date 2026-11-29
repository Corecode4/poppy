const SENSITIVE_KEY_PATTERN =
  /^(password|passwd|secret|api[_-]?key|token|auth[_-]?token|cookie|authorization|private[_-]?key|signing[_-]?key|session|setup[_-]?token|service[_-]?role|database[_-]?url|iban|bic)$/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bgd_[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bsignkey-[A-Za-z0-9_-]{16,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /poppy_session=[^;\s]+/gi,
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s]+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g
];

const PII_PATTERNS: readonly { readonly pattern: RegExp; readonly replacement: string }[] = [
  { pattern: /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/g, replacement: '[REDACTED_IBAN]' },
  { pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, replacement: '[REDACTED_EMAIL]' },
  { pattern: /\+\d{1,3}[\s.-]?\d{2,4}[\s.-]?\d{3,4}[\s.-]?\d{2,5}\b/g, replacement: '[REDACTED_PHONE]' }
];

export interface RedactOptions {
  readonly runtimeSecrets?: readonly string[];
  readonly redactPii?: boolean;
}

export function redactString(input: string, options: RedactOptions = {}): string {
  let out = String(input ?? '');

  if (options.runtimeSecrets) {
    for (const secret of options.runtimeSecrets) {
      if (secret && secret.length >= 8 && out.includes(secret)) {
        out = out.split(secret).join('[REDACTED_SECRET]');
      }
    }
  }

  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]');
  }

  if (options.redactPii) {
    for (const rule of PII_PATTERNS) {
      out = out.replace(rule.pattern, rule.replacement);
    }
  }

  return out;
}

export function redactValue(
  value: unknown,
  options: RedactOptions = {},
  depth = 0
): unknown {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactString(value, options);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, options)
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((item) => redactValue(item, options, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        out[key] = redactValue(val, options, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export interface RedactedLogEntry {
  readonly timestamp: string;
  readonly level: 'info' | 'warn' | 'error';
  readonly event: string;
  readonly traceId: string | null;
  readonly details: Record<string, unknown>;
}

export interface RedactedLogger {
  info(event: string, details?: Record<string, unknown>, traceId?: string | null): RedactedLogEntry;
  warn(event: string, details?: Record<string, unknown>, traceId?: string | null): RedactedLogEntry;
  error(event: string, details?: Record<string, unknown>, traceId?: string | null): RedactedLogEntry;
  getRecentEntries(limit?: number): readonly RedactedLogEntry[];
}

export function createRedactedLogger(options: {
  readonly runtimeSecrets?: readonly string[];
  readonly redactPii?: boolean;
  readonly sink?: (line: string) => void;
  readonly maxBuffered?: number;
} = {}): RedactedLogger {
  const maxBuffered = options.maxBuffered ?? 200;
  const ring: RedactedLogEntry[] = [];
  const redactOpts: RedactOptions = {
    runtimeSecrets: options.runtimeSecrets,
    redactPii: options.redactPii ?? true
  };

  const emit = (
    level: RedactedLogEntry['level'],
    event: string,
    details: Record<string, unknown> = {},
    traceId: string | null = null
  ): RedactedLogEntry => {
    const entry: RedactedLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      event: redactString(event, redactOpts),
      traceId: traceId ? redactString(traceId, redactOpts).slice(0, 64) : null,
      details: redactValue(details, redactOpts) as Record<string, unknown>
    };
    ring.push(entry);
    if (ring.length > maxBuffered) ring.shift();
    if (options.sink) {
      options.sink(JSON.stringify(entry));
    }
    return entry;
  };

  return {
    info: (event, details, traceId) => emit('info', event, details, traceId),
    warn: (event, details, traceId) => emit('warn', event, details, traceId),
    error: (event, details, traceId) => emit('error', event, details, traceId),
    getRecentEntries(limit = 50): readonly RedactedLogEntry[] {
      return ring.slice(-Math.max(1, Math.min(limit, maxBuffered)));
    }
  };
}
