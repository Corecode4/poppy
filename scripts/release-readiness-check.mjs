import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadMigrationFiles } from '../src/db/migrator.ts';
import { validatePlatformConfig } from '../src/config/env.ts';
import { scanRepositoryForSecrets } from '../src/security/secret-scanner.ts';

function parseEnvFile(path) {
  const raw = readFileSync(path, 'utf8');
  const map = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    map[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return map;
}

const root = resolve(process.cwd());
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));

// 1. Dependency pinning check (zero floating semver ranges)
const unpinned = [];
for (const section of ['dependencies', 'devDependencies']) {
  for (const [name, ver] of Object.entries(pkg[section] || {})) {
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(ver))) {
      unpinned.push(`${section}.${name}=${ver}`);
    }
  }
}

// 2. Migration files on disk
const migrations = loadMigrationFiles().map((m) => ({
  id: m.id,
  checksumPrefix: m.checksum.slice(0, 16)
}));

// 3. Repository secret scan
const secretScan = scanRepositoryForSecrets(root);

// 4. Staging vs Production template safety & separation checks (never prints secrets)
const stagingTpl = parseEnvFile(resolve(root, '.env.staging.example'));
const prodTpl = parseEnvFile(resolve(root, '.env.production.example'));
const templateChecks = {
  stagingCustomerAccessDisabled: stagingTpl.FEATURE_CUSTOMER_ACCESS === 'false',
  productionCustomerAccessDisabledByDefault: prodTpl.FEATURE_CUSTOMER_ACCESS === 'false',
  productionDemoFixturesDisabled: prodTpl.FEATURE_DEMO_FIXTURES === 'false',
  financeDeferredInBothTemplates:
    stagingTpl.FEATURE_FINANCE_MODULE === 'false' && prodTpl.FEATURE_FINANCE_MODULE === 'false',
  distinctInngestAppIds:
    Boolean(stagingTpl.INNGEST_APP_ID) &&
    Boolean(prodTpl.INNGEST_APP_ID) &&
    stagingTpl.INNGEST_APP_ID !== prodTpl.INNGEST_APP_ID,
  nonVercelAudioGatewayInTemplates:
    stagingTpl.AUDIO_GATEWAY_HOST_RUNTIME === 'persistent_container' &&
    prodTpl.AUDIO_GATEWAY_HOST_RUNTIME === 'persistent_container'
};

// 5. Current environment target status (STRICTLY BOOLEAN — ZERO SECRETS PRINTED)
const env = process.env;
const configCheck = validatePlatformConfig(env);
const providerTargets = {
  supabasePostgresConfigured: Boolean(env.DATABASE_URL && env.SUPABASE_URL && env.SUPABASE_ANON_KEY),
  emailSenderConfigured: Boolean((env.RESEND_API_KEY?.trim() || env.BREVO_API_KEY?.trim()) && env.POPPY_EMAIL_FROM?.trim()),
  geminiConfigured: Boolean(env.GEMINI_API_KEY),
  geminiPaidTierVerified: String(env.GEMINI_PAID_TIER_VERIFIED || '').toLowerCase() === 'true',
  gradiumConfigured: Boolean(env.GRADIUM_API_KEY),
  gradiumQuotaVerified: String(env.GRADIUM_QUOTA_VERIFIED || '').toLowerCase() === 'true',
  inngestConfigured: Boolean(env.INNGEST_EVENT_KEY && env.INNGEST_SIGNING_KEY),
  hostedAudioGatewayConfigured: Boolean(env.AUDIO_GATEWAY_URL && env.VOICE_GATEWAY_SIGNING_SECRET),
  commercialHostingVerified: String(env.COMMERCIAL_HOSTING_VERIFIED || '').toLowerCase() === 'true',
  customerAccessEnabled: String(env.FEATURE_CUSTOMER_ACCESS || '').toLowerCase() === 'true',
  financeModuleEnabled: String(env.FEATURE_FINANCE_MODULE || '').toLowerCase() === 'true'
};

const openStagingBlockers = [];
if (!providerTargets.supabasePostgresConfigured) {
  openStagingBlockers.push('Missing staging Supabase/Postgres credentials (DATABASE_URL, SUPABASE_URL, SUPABASE_ANON_KEY).');
}
if (!providerTargets.geminiConfigured) {
  openStagingBlockers.push('Missing staging GEMINI_API_KEY.');
}
if (!providerTargets.emailSenderConfigured) {
  openStagingBlockers.push('Missing staging email sender (RESEND_API_KEY, POPPY_EMAIL_FROM).');
}
if (!providerTargets.gradiumConfigured) {
  openStagingBlockers.push('Missing staging Gradium voice credential (GRADIUM_API_KEY).');
}
if (!providerTargets.inngestConfigured) {
  openStagingBlockers.push('Missing staging Inngest credentials (INNGEST_EVENT_KEY, INNGEST_SIGNING_KEY).');
}
if (!providerTargets.hostedAudioGatewayConfigured) {
  openStagingBlockers.push('Missing hosted persistent Audio Gateway target (AUDIO_GATEWAY_URL, VOICE_GATEWAY_SIGNING_SECRET).');
}

const openProductionBlockers = [
  ...openStagingBlockers,
  ...(!providerTargets.commercialHostingVerified
    ? ['COMMERCIAL_HOSTING_VERIFIED is false (Vercel Hobby is strictly non-commercial).']
    : []),
  ...(!providerTargets.geminiPaidTierVerified
    ? ['GEMINI_PAID_TIER_VERIFIED is false (verify paid API billing & zero-training DPA).']
    : []),
  ...(!providerTargets.gradiumQuotaVerified
    ? ['GRADIUM_QUOTA_VERIFIED is false (verify remaining balance, conversion, EU residency & commercial terms).']
    : []),
  'Qualified GDPR/legal & DPA sign-off required before customer launch (no self-certification).',
  'Upstream transitive zod@3.25.76 advisory (GHSA-mrhx-c7xc-m3w5 in inngest@4.27.0) tracked.'
];

const localCandidateReady =
  unpinned.length === 0 &&
  migrations.length === 10 &&
  secretScan.ok &&
  Object.values(templateChecks).every(Boolean) &&
  configCheck.ok &&
  !providerTargets.customerAccessEnabled &&
  !providerTargets.financeModuleEnabled;

const report = {
  checkedAt: new Date().toISOString(),
  localReleaseCandidateReady: localCandidateReady,
  stagingDeployReady: localCandidateReady && openStagingBlockers.length === 0,
  productionCustomerLaunchReady: false,
  dependencyPinning: { ok: unpinned.length === 0, unpinned },
  migrationsOnDiskCount: migrations.length,
  migrations,
  secretScan: { ok: secretScan.ok, scannedFiles: secretScan.scannedFiles, findingsCount: secretScan.findings.length },
  templateChecks,
  currentEnvValid: configCheck.ok,
  providerTargets,
  openStagingBlockers,
  openProductionBlockers
};

console.log(JSON.stringify(report, null, 2));

if (!localCandidateReady) {
  process.exit(1);
}
