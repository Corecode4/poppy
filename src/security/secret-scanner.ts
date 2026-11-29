import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

export interface SecretScanFinding {
  readonly file: string;
  readonly line: number;
  readonly rule: string;
}

export interface SecretScanReport {
  readonly scannedFiles: number;
  readonly findings: readonly SecretScanFinding[];
  readonly ok: boolean;
}

interface SecretRule {
  readonly name: string;
  readonly pattern: RegExp;
}

const SECRET_RULES: readonly SecretRule[] = [
  { name: 'gradium_api_key', pattern: /\bgd_[A-Za-z0-9_-]{24,}\b/ },
  { name: 'google_gemini_api_key', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/ },
  { name: 'openai_or_stripe_secret', pattern: /\bsk-(?:live|proj|test)?-?[A-Za-z0-9_-]{24,}\b/ },
  { name: 'inngest_signing_key', pattern: /\bsignkey-(?:prod|test|branch)-[A-Za-z0-9]{20,}\b/ },
  { name: 'jwt_or_supabase_service_key', pattern: /\beyJhbGciOi[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { name: 'pem_private_key_block', pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'hardcoded_postgres_password', pattern: /postgres(?:ql)?:\/\/[^:\s'"`]+:(?!<|YOUR_|PLACEHOLDER|REDACTED|\$\{)[^@\s'"`]{12,}@(?!127\.0\.0\.1|localhost)/i }
];

const SCANNED_EXTENSIONS = new Set([
  '.ts',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.sql',
  '.yml',
  '.yaml',
  '.html',
  '.css',
  '.md'
]);

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'data',
  'android',
  'coverage',
  'poppy-private-archive'
]);

const SKIP_FILES = new Set([
  '.env',
  '.env.local',
  '.env.staging',
  '.env.production',
  'google-services.json',
  'package-lock.json'
]);

/**
 * Scans repository source, migrations, scripts, public assets, and CI workflows for
 * accidentally committed secrets. Never returns or prints the matched secret value.
 */
export function scanRepositoryForSecrets(rootDir: string): SecretScanReport {
  const findings: SecretScanFinding[] = [];
  let scannedFiles = 0;

  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (SKIP_DIRS.has(entry) || SKIP_FILES.has(entry)) continue;
      const fullPath = join(dir, entry);
      const stat = statSync(fullPath);
      if (stat.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!SCANNED_EXTENSIONS.has(extname(entry).toLowerCase())) continue;
      if (stat.size > 2 * 1024 * 1024) continue;

      scannedFiles += 1;
      const rel = relative(rootDir, fullPath).replace(/\\/g, '/');
      const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/);

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i] ?? '';
        // Skip synthetic test placeholders explicitly tagged with test/synthetic markers
        if (/SYNTHETIC_TEST_SECRET|placeholder|redacted|REDACTED|test-only/i.test(line)) {
          continue;
        }
        for (const rule of SECRET_RULES) {
          if (rule.pattern.test(line)) {
            findings.push({
              file: rel,
              line: i + 1,
              rule: rule.name
            });
          }
        }
      }
    }
  };

  walk(rootDir);
  return {
    scannedFiles,
    findings,
    ok: findings.length === 0
  };
}
