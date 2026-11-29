import { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  createPgliteExecutor,
  seedDualOrganizationFixtures,
  exportLogicalDatabaseBackup,
  restoreAndVerifyLogicalBackup
} from '../src/index.ts';

const source = createPgliteExecutor(new PGlite());
const target = createPgliteExecutor(new PGlite());

try {
  await applyMigrations(source, { targetEnv: 'local' });
  await seedDualOrganizationFixtures(source);

  const backup = await exportLogicalDatabaseBackup(source);
  const report = await restoreAndVerifyLogicalBackup(target, backup, { targetEnv: 'local' });

  console.log(
    JSON.stringify(
      {
        mode: 'local_pglite_pg19_drill',
        backupFormat: backup.formatVersion,
        migrationsCount: backup.appliedMigrations.length,
        manifestSha256Prefix: backup.sha256Manifest.slice(0, 16) + '…',
        restoreReport: report
      },
      null,
      2
    )
  );

  if (!report.ok) process.exit(1);
} finally {
  await source.close();
  await target.close();
}
