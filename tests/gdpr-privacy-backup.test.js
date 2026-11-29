import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  createPgliteExecutor,
  loadMigrationFiles,
  resolveActorMembership,
  seedDualOrganizationFixtures,
  SYNTHETIC_SEED_IDS,
  exportPersonalDataDsar,
  anonymizePersonalDataDsar,
  runOperationalRetentionPurge,
  listPrivacyRequests,
  exportLogicalDatabaseBackup,
  verifyLogicalBackupIntegrity,
  restoreAndVerifyLogicalBackup,
  listComplaintsForActor,
  postPortalCaseMessage
} from '../src/index.ts';

test('migration 0009 upgrades 0001..0008 cleanly and enforces GDPR Art. 15 DSAR export, Art. 17 erasure, and retention purge with strict isolation', async () => {
  const all = loadMigrationFiles();
  assert.ok(all.length >= 9);
  const executor = createPgliteExecutor(new PGlite());
  try {
    await applyMigrations(executor, { upToMigrationId: all[7].id, targetEnv: 'local' });
    await seedDualOrganizationFixtures(executor);
    const upgrade = await applyMigrations(executor, { upToMigrationId: all[8].id, targetEnv: 'local' });
    assert.deepEqual(upgrade.applied, [all[8].id]);
    assert.equal(upgrade.ledger.length, 9);
    await applyMigrations(executor,{targetEnv:'local'});

    const a = SYNTHETIC_SEED_IDS.orgAlpha;
    const b = SYNTHETIC_SEED_IDS.orgBeta;
    const managerA = await resolveActorMembership(executor, a.managerUserId, a.id);
    const tenant1A = await resolveActorMembership(executor, a.tenant1UserId, a.id);
    const tenant2A = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    const managerB = await resolveActorMembership(executor, b.managerUserId, b.id);
    assert.ok(managerA && tenant1A && tenant2A && managerB);

    // Seed a real tenant message and an overdue organization invite to test export, erasure & retention purge
    await postPortalCaseMessage(executor, tenant1A, {
      complaintId: a.complaint1Id,
      body: 'Please call me at 10:00 before entering apartment 3B.'
    });
    await executor.query(
      `INSERT INTO public.organization_invites (organization_id, email, role, token_hash, status, invited_by_user_id, expires_at)
       VALUES ($1::uuid, 'expired.invite@alpenblick.test', 'tenant', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'pending', $2::uuid, now() - interval '2 days')`,
      [a.id, a.managerUserId]
    );

    // 1. Cross-tenant & cross-org DSAR access MUST be denied
    await assert.rejects(
      () => exportPersonalDataDsar(executor, tenant2A, { targetUserId: a.tenant1UserId }),
      /Forbidden/i
    );
    await assert.rejects(
      () => exportPersonalDataDsar(executor, managerB, { targetUserId: a.tenant1UserId }),
      /does not hold a membership/i
    );

    // 2. Self-service DSAR Art. 15 export succeeds with complete scoped data & zero other-tenant PII
    const exp = await exportPersonalDataDsar(executor, tenant1A);
    assert.equal(exp.payload.schemaVersion, 'gdpr-dsar-export.v1');
    assert.equal(exp.payload.financeScopeStatus, 'deferred_by_owner');
    assert.equal(exp.payload.profile.email, 'tenant1@alpenblick.test');
    assert.equal(exp.payload.complaints.length, 1);
    assert.equal(exp.payload.messagesAuthored.length, 1);
    assert.equal(JSON.stringify(exp.payload).includes('tenant2@alpenblick.test'), false);
    assert.equal(JSON.stringify(exp.payload).includes('nordstern.test'), false);

    // 3. GDPR Art. 17 erasure anonymizes PII while preserving immutable audit trail
    const erased = await anonymizePersonalDataDsar(executor, managerA, {
      targetUserId: a.tenant1UserId,
      reason: 'Tenant exercised GDPR Art. 17 right to erasure after moving out.'
    });
    assert.equal(erased.profileAnonymized, true);
    assert.equal(erased.redactedMessages, 1);

    const profileAfter = await executor.query(
      'SELECT email, full_name, is_active, allow_ai_calls FROM public.profiles WHERE id = $1::uuid',
      [a.tenant1UserId]
    );
    assert.match(profileAfter.rows[0].email, /@anonymized\.invalid$/);
    assert.equal(profileAfter.rows[0].full_name, 'Erased User');
    assert.equal(profileAfter.rows[0].is_active, false);
    assert.equal(profileAfter.rows[0].allow_ai_calls, false);

    const msgAfter = await executor.query(
      `SELECT body, redacted FROM public.conversation_messages WHERE sender_user_id = $1::uuid`,
      [a.tenant1UserId]
    );
    assert.equal(msgAfter.rows[0].redacted, true);
    assert.equal(msgAfter.rows[0].body, '[erased per GDPR Art. 17]');

    // Privacy requests ledger recorded both DSAR export & erasure under RLS
    const reqs = await listPrivacyRequests(executor, managerA);
    assert.ok(reqs.some((r) => r.request_type === 'access_export'));
    assert.ok(reqs.some((r) => r.request_type === 'erasure_anonymization'));

    // 4. Operational retention purge expires overdue invites & enforces manager-only role
    await assert.rejects(() => runOperationalRetentionPurge(executor, tenant2A), /Forbidden/i);
    const otherOffice = await runOperationalRetentionPurge(executor, managerB);
    assert.equal(otherOffice.expiredInvites,0);
    const before = await executor.query("SELECT status FROM public.organization_invites WHERE organization_id=$1 AND email='expired.invite@alpenblick.test'",[a.id]);
    assert.equal(before.rows[0].status,'pending');
    const purged = await runOperationalRetentionPurge(executor, managerA);
    assert.equal(purged.expiredInvites, 1);
  } finally {
    await executor.close();
  }
});

test('PostgreSQL backup & restore drill restores full multi-org database with SHA-256 verification, tamper detection, and intact RLS', async () => {
  const source = createPgliteExecutor(new PGlite());
  const cleanTarget = createPgliteExecutor(new PGlite());
  try {
    await applyMigrations(source, { targetEnv: 'local' });
    await seedDualOrganizationFixtures(source);

    // Export full SHA-256 verified logical backup
    const backup = await exportLogicalDatabaseBackup(source);
    assert.equal(backup.formatVersion, 'poppy-logical-backup.v1');
    assert.equal(backup.appliedMigrations.length, loadMigrationFiles().length);
    assert.equal(verifyLogicalBackupIntegrity(backup), true);

    // Tampered backup MUST fail SHA-256 manifest verification before touching target DB
    const tampered = {
      ...backup,
      tables: {
        ...backup.tables,
        organizations: []
      }
    };
    assert.equal(verifyLogicalBackupIntegrity(tampered), false);
    await assert.rejects(() => restoreAndVerifyLogicalBackup(cleanTarget, tampered), /SHA-256 manifest mismatch/i);

    // Clean restore into brand-new empty PostgreSQL 19 instance verifies 100% row parity across all tables
    const report = await restoreAndVerifyLogicalBackup(cleanTarget, backup, { targetEnv: 'local' });
    assert.equal(report.ok, true, `Mismatched tables: ${JSON.stringify(report.mismatchedTables)}`);
    assert.equal(report.manifestVerified, true);
    assert.equal(report.appliedMigrationsCount, loadMigrationFiles().length);
    assert.ok(report.totalRowsRestored >= 20);

    // Verify RLS isolation works identically on the restored PostgreSQL database!
    const a = SYNTHETIC_SEED_IDS.orgAlpha;
    const b = SYNTHETIC_SEED_IDS.orgBeta;
    const restoredAlpha = await listComplaintsForActor(cleanTarget, a.managerUserId);
    const restoredBeta = await listComplaintsForActor(cleanTarget, b.managerUserId);
    assert.equal(restoredAlpha.length, 2);
    assert.equal(restoredBeta.length, 1);
    assert.equal(restoredAlpha.every((c) => c.organization_id === a.id), true);
    assert.equal(restoredBeta.every((c) => c.organization_id === b.id), true);
  } finally {
    await source.close();
    await cleanTarget.close();
  }
});
