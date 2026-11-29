#!/usr/bin/env node
/**
 * Safe versioned PostgreSQL migration runner for Poppy.
 * Usage:
 *   node scripts/db-migrate.mjs --target=local --dry-run
 *   node scripts/db-migrate.mjs --target=staging --dry-run
 *   node scripts/db-migrate.mjs --target=staging --apply
 *
 * Security & safety rules:
 * - Never prints DATABASE_URL or credentials.
 * - Refuses to apply to production without explicit --confirm-production.
 * - Reports missing DATABASE_URL honestly as a blocker instead of faking success.
 */
import { createPgPoolExecutor } from '../src/db/client.ts';
import { applyMigrations, checkMigrationStatus, loadMigrationFiles } from '../src/db/migrator.ts';

const args = new Set(process.argv.slice(2));
const targetArg = [...args].find((arg) => arg.startsWith('--target='))?.split('=')[1] || 'local';
const isApply = args.has('--apply');
const isDryRun = args.has('--dry-run') || !isApply;
const isCheckOnly = args.has('--check');

if (!['local', 'staging', 'production'].includes(targetArg)) {
  console.error('Invalid --target. Expected local, staging, or production.');
  process.exit(1);
}

if (targetArg === 'production' && isApply && !args.has('--confirm-production')) {
  console.error('Refusing to apply migrations to production without explicit --confirm-production flag.');
  process.exit(1);
}

const files = loadMigrationFiles();
console.log(`Found ${files.length} versioned SQL migrations on disk:`);
for (const file of files) {
  console.log(`  - ${file.id} (sha256:${file.checksum.slice(0, 12)}...)`);
}

const databaseUrl = String(process.env.DATABASE_URL || '').trim();
if (!databaseUrl) {
  console.error(
    `BLOCKER: DATABASE_URL is not configured for target "${targetArg}". ` +
      'Set an authorized Postgres/Supabase connection string in your local ignored env before running against a live database.'
  );
  process.exit(2);
}

const executor = createPgPoolExecutor(databaseUrl);
try {
  if (isCheckOnly) {
    const status = await checkMigrationStatus(executor);
    console.log(JSON.stringify(status, null, 2));
    process.exit(status.healthy ? 0 : 1);
  }

  const result = await applyMigrations(executor, {
    dryRun: isDryRun,
    targetEnv: targetArg
  });
  console.log(
    JSON.stringify(
      {
        targetEnv: result.targetEnv,
        dryRun: result.dryRun,
        applied: result.applied,
        pending: result.pending,
        skippedAlreadyApplied: result.skippedAlreadyApplied,
        totalAppliedInLedger: result.ledger.length
      },
      null,
      2
    )
  );
} finally {
  await executor.close();
}
