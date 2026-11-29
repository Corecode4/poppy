import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
  createPgliteExecutor,
  loadMigrationFiles,
  applyMigrations,
  checkMigrationStatus,
  seedDualOrganizationFixtures,
  SYNTHETIC_SEED_IDS,
  resolveActorMembership,
  createComplaintAtomic,
  transitionComplaintStatusAtomic,
  listComplaintsForActor,
  getCommittedCaseSnapshot,
  recordToolCallAtomic,
  reconcileOutboxBatch,
  getDataSyncHealthForActor,
  replayOrganizationOutbox,
  purgeExpiredEphemeralMedia,
  issueSignedAttachmentReadUrl,
  assertNoForbiddenKeys
} from '../src/db/index.ts';

async function createFreshSeededPostgres() {
  const pglite = new PGlite();
  const executor = createPgliteExecutor(pglite);
  await applyMigrations(executor, { targetEnv: 'local' });
  await seedDualOrganizationFixtures(executor);
  return executor;
}

test('fresh database and incremental upgrade path both pass with migration ledger verification', async () => {
  const allMigrations = loadMigrationFiles();
  assert.ok(allMigrations.length >= 4);

  // 1. Fresh database path (dry-run -> apply -> idempotent re-run)
  const freshExec = createPgliteExecutor(new PGlite());
  try {
    const dryRun = await applyMigrations(freshExec, { dryRun: true, targetEnv: 'local' });
    assert.equal(dryRun.pending.length, allMigrations.length);
    assert.equal(dryRun.applied.length, 0);

    const firstApply = await applyMigrations(freshExec, { targetEnv: 'local' });
    assert.equal(firstApply.applied.length, allMigrations.length);
    assert.equal(firstApply.ledger.length, allMigrations.length);

    const secondApply = await applyMigrations(freshExec, { targetEnv: 'local' });
    assert.equal(secondApply.applied.length, 0);
    assert.equal(secondApply.skippedAlreadyApplied.length, allMigrations.length);

    const status = await checkMigrationStatus(freshExec);
    assert.equal(status.healthy, true);
    assert.equal(status.pendingIds.length, 0);
  } finally {
    await freshExec.close();
  }

  // 2. Upgrade path: apply migrations 1..3 -> populate operational records -> upgrade remaining migrations
  const upgradeExec = createPgliteExecutor(new PGlite());
  try {
    const baseApply = await applyMigrations(upgradeExec, {
      targetEnv: 'local',
      upToMigrationId: allMigrations[2].id
    });
    assert.equal(baseApply.applied.length, 3);

    await seedDualOrganizationFixtures(upgradeExec);
    const beforeCount = await upgradeExec.query('SELECT count(*)::int AS n FROM public.complaints');
    assert.equal(beforeCount.rows[0].n, 3);

    const expectedRemainingIds = allMigrations.slice(3).map((m) => m.id);
    const statusBeforeUpgrade = await checkMigrationStatus(upgradeExec);
    assert.deepEqual(statusBeforeUpgrade.pendingIds, expectedRemainingIds);

    const upgradeApply = await applyMigrations(upgradeExec, { targetEnv: 'local' });
    assert.deepEqual(upgradeApply.applied, expectedRemainingIds);
    assert.equal(upgradeApply.ledger.length, allMigrations.length);

    // Existing data preserved intact after upgrade
    const afterCount = await upgradeExec.query('SELECT count(*)::int AS n FROM public.complaints');
    assert.equal(afterCount.rows[0].n, 3);

    // New migration 4 RPC works immediately
    const a = SYNTHETIC_SEED_IDS.orgAlpha;
    const toolRes = await recordToolCallAtomic(upgradeExec, {
      organizationId: a.id,
      agentRunId: a.agentRun1Id,
      actorUserId: a.managerUserId,
      toolName: 'get_policy',
      actionIntent: { organizationId: a.id },
      policyDecision: 'allow',
      policyReasonCode: 'ROUTINE_PREAUTHORIZED_ALLOWED',
      executionStatus: 'succeeded',
      resultSummary: { policyVersion: '2026-11-29.v1' },
      correlationId: 'corr-upgrade-1',
      idempotencyKey: 'tool:upgrade:1'
    });
    assert.equal(toolRes.deduplicated, false);
    assert.ok(toolRes.toolCallId);
  } finally {
    await upgradeExec.close();
  }
});

test('PostgreSQL RLS enforces tenant, manager, contractor least privilege and denies cross-organization access', async () => {
  const executor = await createFreshSeededPostgres();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const b = SYNTHETIC_SEED_IDS.orgBeta;

  try {
    // Server-side authoritative membership resolution
    const managerMembership = await resolveActorMembership(executor, a.managerUserId, a.id);
    assert.equal(managerMembership?.role, 'manager');
    const crossOrgMembership = await resolveActorMembership(executor, a.managerUserId, b.id);
    assert.equal(crossOrgMembership, null);

    // 1. Org Alpha Manager: sees Org Alpha complaints ONLY; ZERO Org Beta rows
    const alphaManagerComplaints = await listComplaintsForActor(executor, a.managerUserId);
    assert.deepEqual(
      alphaManagerComplaints.map((c) => c.reference_code).sort(),
      ['P-ALP001', 'P-ALP002']
    );

    const betaManagerComplaints = await listComplaintsForActor(executor, b.managerUserId);
    assert.deepEqual(
      betaManagerComplaints.map((c) => c.reference_code),
      ['P-BET001']
    );

    // Cross-organization write denied by RLS for Org Alpha Manager targeting Org Beta
    await assert.rejects(
      () =>
        executor.asActor(a.managerUserId, async (tx) => {
          await tx.query(
            `INSERT INTO public.properties (
               organization_id, property_code, name, street_address, postal_code, city
             ) VALUES ($1, 'HACK-999', 'Injected', 'Bad St', '20095', 'Hamburg')`,
            [b.id]
          );
        }),
      /row-level security policy/i
    );

    // 2. Org Alpha Tenant 1: sees ONLY own complaint P-ALP001 (NOT Tenant 2's P-ALP002, NOT Org Beta's P-BET001)
    const tenant1Complaints = await listComplaintsForActor(executor, a.tenant1UserId);
    assert.deepEqual(
      tenant1Complaints.map((c) => c.reference_code),
      ['P-ALP001']
    );

    const tenant2Complaints = await listComplaintsForActor(executor, a.tenant2UserId);
    assert.deepEqual(
      tenant2Complaints.map((c) => c.reference_code),
      ['P-ALP002']
    );

    // Tenant cannot read policies, audit_events, or transactional_outbox even inside own org
    const tenantRestrictedReads = await executor.asActor(a.tenant1UserId, async (tx) => {
      const policies = await tx.query('SELECT * FROM public.policies');
      const audits = await tx.query('SELECT * FROM public.audit_events');
      const outbox = await tx.query('SELECT * FROM public.transactional_outbox');
      return {
        policies: policies.rows.length,
        audits: audits.rows.length,
        outbox: outbox.rows.length
      };
    });
    assert.deepEqual(tenantRestrictedReads, { policies: 0, audits: 0, outbox: 0 });

    // Spoofing user_metadata role='manager' in session config does NOT grant manager access
    const spoofedReads = await executor.asActor(a.tenant1UserId, async (tx) => {
      await tx.query("SELECT set_config('request.jwt.claims', '{\"user_metadata\":{\"role\":\"manager\"}}', true)");
      const complaints = await tx.query('SELECT reference_code FROM public.complaints');
      const policies = await tx.query('SELECT * FROM public.policies');
      return {
        codes: complaints.rows.map((r) => r.reference_code),
        policies: policies.rows.length
      };
    });
    assert.deepEqual(spoofedReads, { codes: ['P-ALP001'], policies: 0 });

    // Tenant 1 cannot spoof another actor ID or open a complaint in Org Beta
    await assert.rejects(
      () =>
        createComplaintAtomic(executor, {
          organizationId: b.id,
          actorUserId: a.tenant1UserId,
          propertyId: b.propertyId,
          unitId: b.unit1Id,
          tenancyId: b.tenancy1Id,
          tenantUserId: a.tenant1UserId,
          referenceCode: 'P-CROSS1',
          channel: 'web_text',
          language: 'de',
          category: 'water_leak',
          urgency: 'routine',
          title: 'Cross org attempt',
          description: 'Should fail',
          idempotencyKey: 'cross:1',
          correlationId: 'corr-cross-1'
        }),
      /Unauthorized/i
    );

    // 3. Contractor 1 (assigned to P-ALP001) sees ONLY P-ALP001; Contractor 2 (unassigned) sees ZERO complaints
    const contractor1Complaints = await listComplaintsForActor(executor, a.contractor1UserId);
    assert.deepEqual(
      contractor1Complaints.map((c) => c.reference_code),
      ['P-ALP001']
    );

    const contractor2Complaints = await listComplaintsForActor(executor, a.contractor2UserId);
    assert.equal(contractor2Complaints.length, 0);

    // Contractor cannot open tenant complaints via RPC
    await assert.rejects(
      () =>
        createComplaintAtomic(executor, {
          organizationId: a.id,
          actorUserId: a.contractor1UserId,
          propertyId: a.propertyId,
          unitId: a.unit1Id,
          tenancyId: a.tenancy1Id,
          tenantUserId: a.tenant1UserId,
          referenceCode: 'P-CONT01',
          channel: 'web_text',
          language: 'de',
          category: 'water_leak',
          urgency: 'routine',
          title: 'Contractor attempt',
          description: 'Should fail',
          idempotencyKey: 'cont:1',
          correlationId: 'corr-cont-1'
        }),
      /Forbidden/i
    );

    // 4. Private storage signed access enforces RLS across orgs and roles
    const signingSecret = 'synthetic-local-storage-signing-secret-2026';
    const tenant1Signed = await issueSignedAttachmentReadUrl({
      executor,
      actorUserId: a.tenant1UserId,
      attachmentId: a.attachment1Id,
      localSigningSecret: signingSecret
    });
    assert.ok(tenant1Signed);
    assert.equal(tenant1Signed.bucket, 'poppy-private-evidence');
    assert.match(tenant1Signed.signedUrl, /sig=/);

    const contractor1Signed = await issueSignedAttachmentReadUrl({
      executor,
      actorUserId: a.contractor1UserId,
      attachmentId: a.attachment1Id,
      localSigningSecret: signingSecret
    });
    assert.ok(contractor1Signed);

    // Tenant 2, unassigned Contractor 2, and Org Beta Manager are ALL denied Org Alpha's attachment
    assert.equal(
      await issueSignedAttachmentReadUrl({
        executor,
        actorUserId: a.tenant2UserId,
        attachmentId: a.attachment1Id,
        localSigningSecret: signingSecret
      }),
      null
    );
    assert.equal(
      await issueSignedAttachmentReadUrl({
        executor,
        actorUserId: a.contractor2UserId,
        attachmentId: a.attachment1Id,
        localSigningSecret: signingSecret
      }),
      null
    );
    assert.equal(
      await issueSignedAttachmentReadUrl({
        executor,
        actorUserId: b.managerUserId,
        attachmentId: a.attachment1Id,
        localSigningSecret: signingSecret
      }),
      null
    );
  } finally {
    await executor.close();
  }
});

test('atomic writes guarantee idempotency, optimistic concurrency, append-only audit, no hidden reasoning, and media retention purge', async () => {
  const executor = await createFreshSeededPostgres();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;

  try {
    // 1. Duplicate create events produce ONE logical complaint + ONE status_event + ONE audit + ONE outbox event
    const createPayload = {
      organizationId: a.id,
      actorUserId: a.tenant1UserId,
      propertyId: a.propertyId,
      unitId: a.unit1Id,
      tenancyId: a.tenancy1Id,
      tenantUserId: a.tenant1UserId,
      referenceCode: 'P-NEW101',
      channel: 'web_text',
      language: 'de',
      category: 'heating',
      urgency: 'urgent',
      title: 'Heizung im Wohnzimmer kalt',
      description: 'Seit heute Morgen bleibt der Heizkörper im Wohnzimmer kalt.',
      idempotencyKey: 'idem:create:new101',
      correlationId: 'corr-new101'
    };

    const first = await createComplaintAtomic(executor, createPayload);
    assert.equal(first.deduplicated, false);
    assert.equal(first.status, 'intake');
    assert.equal(first.version, 1);

    const duplicate = await createComplaintAtomic(executor, createPayload);
    assert.equal(duplicate.deduplicated, true);
    assert.equal(duplicate.complaintId, first.complaintId);
    assert.equal(duplicate.outboxEventId, first.outboxEventId);

    const outboxRows = await executor.query(
      'SELECT * FROM public.transactional_outbox WHERE aggregate_id = $1',
      [first.complaintId]
    );
    assert.equal(outboxRows.rows.length, 1);

    // 2. Duplicate status transitions produce ONE logical change; stale versions fail closed
    const trans1 = await transitionComplaintStatusAtomic(executor, {
      organizationId: a.id,
      complaintId: first.complaintId,
      actorUserId: a.managerUserId,
      actorType: 'manager',
      expectedVersion: 1,
      toStatus: 'triaged',
      reason: 'Classified as urgent heating issue',
      idempotencyKey: 'idem:triage:new101',
      correlationId: 'corr-new101-triage',
      externalReference: 'ext-triage-1'
    });
    assert.equal(trans1.deduplicated, false);
    assert.equal(trans1.version, 2);

    const transDuplicate = await transitionComplaintStatusAtomic(executor, {
      organizationId: a.id,
      complaintId: first.complaintId,
      actorUserId: a.managerUserId,
      actorType: 'manager',
      expectedVersion: 1,
      toStatus: 'triaged',
      reason: 'Classified as urgent heating issue',
      idempotencyKey: 'idem:triage:new101',
      correlationId: 'corr-new101-triage'
    });
    assert.equal(transDuplicate.deduplicated, true);
    assert.equal(transDuplicate.version, 2);

    // Stale expectedVersion with a NEW idempotency key triggers optimistic concurrency conflict
    await assert.rejects(
      () =>
        transitionComplaintStatusAtomic(executor, {
          organizationId: a.id,
          complaintId: first.complaintId,
          actorUserId: a.managerUserId,
          actorType: 'manager',
          expectedVersion: 1,
          toStatus: 'escalated',
          reason: 'Stale client attempt',
          idempotencyKey: 'idem:stale:new101',
          correlationId: 'corr-new101-stale'
        }),
      /Optimistic concurrency conflict/i
    );

    // 3. Append-only audit_events rejects UPDATE and DELETE at the Postgres trigger level
    const auditRow = await executor.query(
      'SELECT id FROM public.audit_events WHERE entity_id = $1 LIMIT 1',
      [first.complaintId]
    );
    assert.ok(auditRow.rows[0]?.id);
    await assert.rejects(
      () =>
        executor.query("UPDATE public.audit_events SET outcome = 'failed' WHERE id = $1", [
          auditRow.rows[0].id
        ]),
      /append-only/i
    );
    await assert.rejects(
      () => executor.query('DELETE FROM public.audit_events WHERE id = $1', [auditRow.rows[0].id]),
      /append-only/i
    );

    // 4. Hidden model reasoning rejected in TypeScript AND PostgreSQL CHECK constraints
    assert.throws(() => assertNoForbiddenKeys({ chain_of_thought: 'secret' }, 'test'), /Forbidden key/);
    await assert.rejects(
      () =>
        executor.query(
          `INSERT INTO public.agent_runs (
             organization_id, handler, model_name, policy_version, status, decision_summary,
             correlation_id, idempotency_key
           ) VALUES ($1, 'decision', 'gemini', 'v1', 'completed', '{"hidden_reasoning":"never"}'::jsonb, 'c1', 'run:bad')`,
          [a.id]
        ),
      /check constraint/i
    );

    // 5. Audio/transcript retention minimization enforced & purgeable
    await assert.rejects(
      () =>
        executor.query(
          `INSERT INTO public.call_sessions (
             organization_id, caller_user_id, callee_type, recording_opt_in, audio_storage_path
           ) VALUES ($1, $2, 'ai_agent', false, $3)`,
          [a.id, a.tenant1UserId, `${a.id}/calls/unconsented.wav`]
        ),
      /check constraint/i
    );

    await executor.query(
      `INSERT INTO public.call_sessions (
         organization_id, caller_user_id, callee_type, status, recording_opt_in,
         transcript_summary, transcript_retention_expires_at,
         audio_storage_path, audio_retention_expires_at
       ) VALUES ($1, $2, 'ai_agent', 'completed', true, 'Expired summary', now() - interval '1 day', $3, now() - interval '1 hour')`,
      [a.id, a.tenant1UserId, `${a.id}/calls/expired.wav`]
    );
    const purged = await purgeExpiredEphemeralMedia(executor);
    assert.equal(purged.redactedCallTranscripts, 1);
    assert.equal(purged.clearedCallAudio, 1);
  } finally {
    await executor.close();
  }
});

test('outbox reconciliation, stale/dead-letter alerts, manager replay recovery, and refresh/reconnect state restoration pass', async () => {
  const executor = await createFreshSeededPostgres();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const b = SYNTHETIC_SEED_IDS.orgBeta;

  try {
    const created = await createComplaintAtomic(executor, {
      organizationId: a.id,
      actorUserId: a.tenant1UserId,
      propertyId: a.propertyId,
      unitId: a.unit1Id,
      tenancyId: a.tenancy1Id,
      tenantUserId: a.tenant1UserId,
      referenceCode: 'P-SYN001',
      channel: 'in_app_voice',
      language: 'en',
      category: 'water_leak',
      urgency: 'routine',
      title: 'Under-sink drip',
      description: 'Slow drip under kitchen sink.',
      idempotencyKey: 'idem:sync:001',
      correlationId: 'corr-sync-001'
    });

    // Simulate failed external delivery exhausting retries -> dead_letter
    await executor.query('UPDATE public.transactional_outbox SET max_attempts = 1 WHERE id = $1', [
      created.outboxEventId
    ]);
    const failedPass = await reconcileOutboxBatch(executor, 'worker-test-1', async () => {
      throw new Error('Downstream webhook timeout');
    });
    assert.equal(failedPass.claimedCount, 1);
    assert.equal(failedPass.deadLetteredCount, 1);

    // Data-sync health view flags Org Alpha alert ONLY (Org Beta manager sees zero Org Alpha alerts)
    const alphaHealth = await getDataSyncHealthForActor(executor, a.managerUserId);
    assert.equal(alphaHealth.healthy, false);
    assert.equal(alphaHealth.organizations.length, 1);
    assert.equal(alphaHealth.organizations[0].organization_slug, a.slug);
    assert.equal(Number(alphaHealth.organizations[0].dead_letter_count), 1);
    assert.ok(alphaHealth.alerts.some((alert) => /dead-letter/i.test(alert.reason)));

    const betaHealth = await getDataSyncHealthForActor(executor, b.managerUserId);
    assert.equal(betaHealth.healthy, true);
    assert.equal(betaHealth.organizations.length, 1);
    assert.equal(betaHealth.organizations[0].organization_slug, b.slug);

    // Org Beta manager CANNOT replay Org Alpha's outbox
    await assert.rejects(
      () => replayOrganizationOutbox(executor, b.managerUserId, a.id, 'corr-cross-replay'),
      /Forbidden/i
    );

    // Org Alpha manager runs recovery/replay -> event transitions back to pending -> publishes cleanly
    const replayedCount = await replayOrganizationOutbox(
      executor,
      a.managerUserId,
      a.id,
      'corr-alpha-replay'
    );
    assert.equal(replayedCount, 1);

    const publishedExternalRefs = [];
    const recoveredPass = await reconcileOutboxBatch(executor, 'worker-test-2', async (event) => {
      const ref = `inngest:${event.id}`;
      publishedExternalRefs.push(ref);
      return { externalReference: ref };
    });
    assert.equal(recoveredPass.publishedCount, 1);
    assert.equal(publishedExternalRefs.length, 1);

    const recoveredHealth = await getDataSyncHealthForActor(executor, a.managerUserId);
    assert.equal(recoveredHealth.healthy, true);
    assert.equal(Number(recoveredHealth.organizations[0].published_count), 1);

    // Refresh / reconnect restores committed state cleanly (and cross-org actors receive null)
    await transitionComplaintStatusAtomic(executor, {
      organizationId: a.id,
      complaintId: created.complaintId,
      actorUserId: a.managerUserId,
      actorType: 'manager',
      expectedVersion: 1,
      toStatus: 'awaiting_assignment',
      reason: 'Ready for contractor routing',
      idempotencyKey: 'idem:sync:001:awaiting',
      correlationId: 'corr-sync-001-t2'
    });

    const restoredForTenant = await getCommittedCaseSnapshot(
      executor,
      a.tenant1UserId,
      created.complaintId
    );
    assert.ok(restoredForTenant);
    assert.equal(restoredForTenant.committedVersion, 2);
    assert.equal(restoredForTenant.complaint.status, 'awaiting_assignment');
    assert.equal(restoredForTenant.statusEvents.length, 2);

    const restoredForOtherTenant = await getCommittedCaseSnapshot(
      executor,
      a.tenant2UserId,
      created.complaintId
    );
    assert.equal(restoredForOtherTenant, null);

    const restoredForOtherOrg = await getCommittedCaseSnapshot(
      executor,
      b.managerUserId,
      created.complaintId
    );
    assert.equal(restoredForOtherOrg, null);
  } finally {
    await executor.close();
  }
});
