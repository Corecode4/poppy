import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  checkMigrationStatus,
  createPgliteExecutor,
  loadMigrationFiles,
  validatePlatformConfig,
  createPlatformFoundation
} from '../src/index.ts';

function parseEnvTemplate(filename) {
  const raw = readFileSync(resolve(process.cwd(), filename), 'utf8');
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) out[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
  }
  return out;
}

test('release candidate pins 100% of dependencies to exact versions and preserves fail-closed staging/prod templates', () => {
  const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
  const exactSemver = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

  for (const section of ['dependencies', 'devDependencies']) {
    for (const [dep, ver] of Object.entries(pkg[section] || {})) {
      assert.match(
        String(ver),
        exactSemver,
        `Dependency ${section}.${dep} must be pinned to an exact version (found "${ver}")`
      );
    }
  }

  const staging = parseEnvTemplate('.env.staging.example');
  const prod = parseEnvTemplate('.env.production.example');

  assert.equal(staging.APP_ENV, 'staging');
  assert.equal(prod.APP_ENV, 'production');
  assert.equal(prod.NODE_ENV, 'production');
  assert.equal(staging.FEATURE_CUSTOMER_ACCESS, 'false');
  assert.equal(prod.FEATURE_CUSTOMER_ACCESS, 'false');
  assert.equal(prod.FEATURE_DEMO_FIXTURES, 'false');
  assert.equal(staging.FEATURE_FINANCE_MODULE, 'false');
  assert.equal(prod.FEATURE_FINANCE_MODULE, 'false');
  assert.equal(prod.COMMERCIAL_HOSTING_VERIFIED, 'false');
  assert.notEqual(staging.INNGEST_APP_ID, prod.INNGEST_APP_ID);
  assert.equal(staging.AUDIO_GATEWAY_HOST_RUNTIME, 'persistent_container');
  assert.equal(prod.AUDIO_GATEWAY_HOST_RUNTIME, 'persistent_container');

  // Hard launch gates: non-commercial hosting or staging cannot enable customer access
  const nonCommercialProd = validatePlatformConfig({
    NODE_ENV: 'production',
    APP_ENV: 'production',
    COMMERCIAL_HOSTING_VERIFIED: 'false',
    FEATURE_CUSTOMER_ACCESS: 'true'
  });
  assert.equal(nonCommercialProd.ok, false);

  const stagingCustomerAccess = validatePlatformConfig({
    NODE_ENV: 'development',
    APP_ENV: 'staging',
    COMMERCIAL_HOSTING_VERIFIED: 'true',
    FEATURE_CUSTOMER_ACCESS: 'true'
  });
  assert.equal(stagingCustomerAccess.ok, false);

  // Readiness report never exposes raw secret values
  const syntheticSecret = ['SYNTHETIC_TEST_SECRET', 'releaseCheckSecret999999'].join('_');
  const foundation = createPlatformFoundation({
    APP_ENV: 'local',
    GRADIUM_API_KEY: syntheticSecret,
    GEMINI_API_KEY: syntheticSecret,
    POPPY_SETUP_TOKEN: syntheticSecret
  });
  const serialized = JSON.stringify(foundation.getReadinessReport());
  assert.equal(serialized.includes(syntheticSecret), false);
});

test('all 9 versioned migrations (0001..0009) pass fresh apply, checksum verification, and idempotent re-run', async () => {
  const files = loadMigrationFiles();
  assert.equal(files.length, 9, `Expected 9 versioned migrations on disk, found ${files.length}`);

  const executor = createPgliteExecutor(new PGlite());
  try {
    const first = await applyMigrations(executor, { targetEnv: 'local' });
    assert.equal(first.applied.length, 9);
    assert.equal(first.ledger.length, 9);

    // Re-running must be a strict no-op with 0 checksum mismatches
    const second = await applyMigrations(executor, { targetEnv: 'local' });
    assert.equal(second.applied.length, 0);
    assert.equal(second.skippedAlreadyApplied.length, 9);

    const status = await checkMigrationStatus(executor);
    assert.equal(status.healthy, true);
    assert.equal(status.pendingIds.length, 0);
    assert.equal(status.checksumMismatches.length, 0);
  } finally {
    await executor.close();
  }
});
