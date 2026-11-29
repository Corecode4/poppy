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
  submitStructuredIntake,
  createWorkOrderAndSendOffer,
  respondToWorkOrderOffer,
  manageAppointment,
  advanceWorkOrderExecution,
  submitTenantVerificationOrFeedback,
  requestExceptionClosureApproval,
  approveExceptionClosure,
  closeVerifiedComplaint,
  reopenOrDisputeComplaint,
  getCaseClosureSummary,
  getManagerOperationalReports,
  formatOperationalReportCsv,
  validatePlatformConfig
} from '../src/index.ts';

async function setupClosurePostgres() {
  const executor = createPgliteExecutor(new PGlite());
  await applyMigrations(executor, { targetEnv: 'local' });
  await seedDualOrganizationFixtures(executor);
  return executor;
}

test('migration 0008 upgrades 0001..0007 cleanly and enforces org/role isolation on closure summaries & operational reports', async () => {
  const all = loadMigrationFiles();
  assert.ok(all.length >= 8);
  const executor = createPgliteExecutor(new PGlite());
  try {
    await applyMigrations(executor, { upToMigrationId: all[6].id, targetEnv: 'local' });
    await seedDualOrganizationFixtures(executor);
    const upgrade = await applyMigrations(executor, { upToMigrationId: all[7].id, targetEnv: 'local' });
    assert.deepEqual(upgrade.applied, [all[7].id]);
    assert.equal(upgrade.ledger.length, 8);

    const a = SYNTHETIC_SEED_IDS.orgAlpha;
    const b = SYNTHETIC_SEED_IDS.orgBeta;
    const managerA = await resolveActorMembership(executor, a.managerUserId, a.id);
    const managerB = await resolveActorMembership(executor, b.managerUserId, b.id);
    const tenantA = await resolveActorMembership(executor, a.tenant1UserId, a.id);
    const contractorA = await resolveActorMembership(executor, a.contractor1UserId, a.id);
    assert.ok(managerA && managerB && tenantA && contractorA);

    // Tenant and contractor CANNOT pull manager operational reports
    await assert.rejects(() => getManagerOperationalReports(executor, tenantA), /Forbidden/i);
    await assert.rejects(() => getManagerOperationalReports(executor, contractorA), /Forbidden/i);

    // Org Alpha & Org Beta reports strictly isolate their own organizations
    const reportA = await getManagerOperationalReports(executor, managerA);
    const reportB = await getManagerOperationalReports(executor, managerB);
    assert.equal(reportA.organizationId, a.id);
    assert.equal(reportB.organizationId, b.id);
    assert.equal(reportA.overview.total_cases, 2);
    assert.equal(reportB.overview.total_cases, 1);
    assert.equal(reportA.financeScopeStatus, 'deferred_by_owner');
  } finally {
    await executor.close();
  }
});

test('premature closure of unverified repairs is blocked & audited; finance deferral stays enforced', async () => {
  const executor = await setupClosurePostgres();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  try {
    const manager = await resolveActorMembership(executor, a.managerUserId, a.id);
    const contractor = await resolveActorMembership(executor, a.contractor1UserId, a.id);
    assert.ok(manager && contractor);

    // Confirm finance module stays hard-blocked by owner directive
    const financeAttempt = validatePlatformConfig({
      APP_ENV: 'local',
      FEATURE_FINANCE_MODULE: 'true'
    });
    assert.equal(financeAttempt.ok, false);

    // 1. Seeded complaint1 is 'scheduled' (no completion evidence, no tenant verify) -> MUST reject closure!
    await assert.rejects(
      () =>
        closeVerifiedComplaint(executor, manager, {
          complaintId: a.complaint1Id,
          expectedVersion: 1,
          summaryNote: 'Trying to close scheduled case early'
        }),
      /Premature closure blocked/i
    );

    // 2. Contractor submits completion evidence -> 'awaiting_verification', STILL no tenant verify -> MUST reject!
    const completed = await advanceWorkOrderExecution(executor, {
      organizationId: a.id,
      workOrderId: a.workOrder1Id,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      action: 'submit_completion',
      expectedWorkOrderVersion: 1,
      summary: 'Replaced worn tap washer and verified no leak.',
      idempotencyKey: 'closure-test:comp1'
    });
    assert.equal(completed.workOrderStatus, 'awaiting_verification');

    const cmpAfterComp = await executor.query(
      'SELECT version FROM public.complaints WHERE id = $1::uuid',
      [a.complaint1Id]
    );
    const currentVersion = Number(cmpAfterComp.rows[0].version);

    await assert.rejects(
      () =>
        closeVerifiedComplaint(executor, manager, {
          complaintId: a.complaint1Id,
          expectedVersion: currentVersion,
          summaryNote: 'Trying to silently close without tenant confirmation or approved exception'
        }),
      /Premature closure blocked/i
    );

    // 3. Contractor CANNOT close even if trying directly
    await assert.rejects(
      () =>
        closeVerifiedComplaint(executor, contractor, {
          complaintId: a.complaint1Id,
          expectedVersion: currentVersion,
          summaryNote: 'Contractor self-close attempt'
        }),
      /Forbidden/i
    );

    // Verify all 3 denied attempts produced permanent append-only audit_events
    const deniedAudits = await executor.query(
      `SELECT count(*)::integer AS cnt
       FROM public.audit_events
       WHERE organization_id = $1::uuid AND entity_id = $2::uuid AND action = 'complaint.close_denied' AND outcome = 'denied'`,
      [a.id, a.complaint1Id]
    );
    assert.ok(Number(deniedAudits.rows[0].cnt) >= 3);
  } finally {
    await executor.close();
  }
});

test('full verified completion -> atomic non-financial closure summary -> reopen/dispute blocks re-closure -> approved exception closes cleanly', async () => {
  const executor = await setupClosurePostgres();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  try {
    const manager = await resolveActorMembership(executor, a.managerUserId, a.id);
    const tenant2 = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    assert.ok(manager && tenant2);

    const sampleJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]).toString('base64');

    // 1. Intake with photo -> offer -> accept -> confirm -> start -> submit completion evidence
    const intake = await submitStructuredIntake(executor, tenant2, {
      channel: 'web_text',
      language: 'de',
      title: 'Spülbecken Siphon undicht',
      symptoms: 'Der Siphon unter der Küchenspüle tropft bei Benutzung.',
      onsetDescription: 'Seit gestern',
      locationInUnit: 'Küche',
      accessPreferences: 'Vormittags',
      photo: { mimeType: 'image/jpeg', dataBase64: sampleJpeg },
      duplicateAction: 'create_new',
      idempotencyKey: 'closure:e2e:c1'
    });
    assert.equal(intake.ok, true);

    const slotRes = await executor.query(
      `SELECT id FROM public.contractor_availability
       WHERE organization_id = $1::uuid AND contractor_id = $2::uuid AND status = 'available' LIMIT 1`,
      [a.id, a.contractor1Id]
    );
    const offer = await createWorkOrderAndSendOffer(executor, {
      organizationId: a.id,
      complaintId: intake.complaintId,
      trade: 'plumbing',
      scopeSummary: 'Replace kitchen sink trap gasket',
      contractorId: a.contractor1Id,
      availabilitySlotId: slotRes.rows[0].id,
      offerRound: 1,
      expiresAtIso: new Date(Date.now() + 86_400_000).toISOString(),
      workOrderIdempotencyKey: `wo:close:${intake.complaintId}`,
      offerIdempotencyKey: `offer:close:${intake.complaintId}`,
      correlationId: 'corr-close-e2e'
    });
    const accepted = await respondToWorkOrderOffer(executor, {
      organizationId: a.id,
      offerId: offer.offerId,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      decision: 'accept',
      expectedWorkOrderVersion: offer.workOrderVersion,
      idempotencyKey: 'close:e2e:acc'
    });
    await manageAppointment(executor, {
      organizationId: a.id,
      appointmentId: accepted.appointmentId,
      actorUserId: a.tenant2UserId,
      actorType: 'tenant',
      action: 'confirm',
      expectedAppointmentVersion: 1,
      idempotencyKey: 'close:e2e:conf'
    });
    const woAfterConfirm = await executor.query(
      'SELECT version FROM public.work_orders WHERE id = $1::uuid',
      [offer.workOrderId]
    );
    const completed = await advanceWorkOrderExecution(executor, {
      organizationId: a.id,
      workOrderId: offer.workOrderId,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      action: 'submit_completion',
      expectedWorkOrderVersion: Number(woAfterConfirm.rows[0].version),
      summary: 'Installed new siphon gasket and pressure-tested drain for 10 minutes.',
      evidenceFile: { mimeType: 'image/jpeg', dataBase64: sampleJpeg },
      idempotencyKey: 'close:e2e:comp'
    });
    assert.equal(completed.workOrderStatus, 'awaiting_verification');

    // 2. Tenant confirms physical completion
    const cmpBeforeVerify = await executor.query(
      'SELECT version FROM public.complaints WHERE id = $1::uuid',
      [intake.complaintId]
    );
    const verified = await submitTenantVerificationOrFeedback(executor, tenant2, {
      complaintId: intake.complaintId,
      action: 'verify_resolution',
      expectedVersion: Number(cmpBeforeVerify.rows[0].version),
      rating: 5,
      comment: 'Dry and completely fixed, thank you!'
    });
    assert.equal(verified.complaintStatus, 'resolved');

    // 3. Manager atomically closes verified case with non-financial closure summary
    const cmpBeforeClose = await executor.query(
      'SELECT version FROM public.complaints WHERE id = $1::uuid',
      [intake.complaintId]
    );
    const closed = await closeVerifiedComplaint(executor, manager, {
      complaintId: intake.complaintId,
      expectedVersion: Number(cmpBeforeClose.rows[0].version),
      summaryNote: 'Completed plumbing repair verified by tenant with intake and completion photo evidence.',
      idempotencyKey: 'close:e2e:final1'
    });
    assert.equal(closed.complaintStatus, 'closed');
    assert.equal(closed.verificationPathway, 'tenant_confirmed');
    assert.equal(closed.slaMet, true);
    assert.equal(closed.deduplicated, false);

    // Duplicate close idempotency key produces strictly ONE logical closure
    const dupClose = await closeVerifiedComplaint(executor, manager, {
      complaintId: intake.complaintId,
      expectedVersion: Number(cmpBeforeClose.rows[0].version),
      summaryNote: 'Duplicate close replay',
      idempotencyKey: 'close:e2e:final1'
    });
    assert.equal(dupClose.deduplicated, true);
    assert.equal(dupClose.closureSummaryId, closed.closureSummaryId);

    // Inspect stored non-financial closure summary (dates, timeline, evidence refs, finance deferred)
    const summaryData = await getCaseClosureSummary(executor, tenant2, intake.complaintId);
    assert.ok(summaryData.activeSummary);
    assert.equal(summaryData.activeSummary.finance_scope_status, 'deferred_by_owner');
    assert.ok(Array.isArray(summaryData.activeSummary.actions_timeline));
    assert.ok(summaryData.activeSummary.actions_timeline.length >= 2);
    assert.ok(Array.isArray(summaryData.activeSummary.evidence_references));
    assert.equal(summaryData.activeSummary.evidence_references.length, 2); // intake photo + completion photo

    // 4. Tenant REOPENS / DISPUTES after closure -> supersedes closure summary, escalates, blocks immediate re-close!
    const reopened = await reopenOrDisputeComplaint(executor, tenant2, {
      complaintId: intake.complaintId,
      expectedVersion: closed.complaintVersion,
      reason: 'Small drip returned under the trap after running hot water.',
      disputeEvidenceFile: { mimeType: 'image/jpeg', dataBase64: sampleJpeg },
      idempotencyKey: 'reopen:e2e:1'
    });
    assert.equal(reopened.complaintStatus, 'escalated');
    assert.equal(reopened.supersededClosureCount, 1);
    assert.ok(reopened.disputeAttachmentId);
    assert.ok(reopened.escalationApprovalId);

    // Attempting to re-close while dispute is unresolved MUST FAIL!
    await assert.rejects(
      () =>
        closeVerifiedComplaint(executor, manager, {
          complaintId: intake.complaintId,
          expectedVersion: reopened.complaintVersion,
          summaryNote: 'Attempt to close while dispute still open',
          idempotencyKey: 'close:e2e:blocked-dispute'
        }),
      /open tenant reopen\/dispute exists/i
    );

    // 5. Approved manager exception closure pathway resolves documented follow-up dispute
    const excReq = await requestExceptionClosureApproval(executor, manager, {
      complaintId: intake.complaintId,
      reason: 'Follow-up inspection tightened compression nut; tenant confirmed verbally on site but unavailable online.'
    });
    // Still pending -> MUST NOT allow closure yet!
    await assert.rejects(
      () =>
        closeVerifiedComplaint(executor, manager, {
          complaintId: intake.complaintId,
          expectedVersion: reopened.complaintVersion,
          summaryNote: 'Pending exception should not allow closure',
          exceptionApprovalId: excReq.approvalId,
          idempotencyKey: 'close:e2e:pending-exc'
        }),
      /Premature closure blocked/i
    );

    const excApproved = await approveExceptionClosure(executor, manager, {
      approvalId: excReq.approvalId,
      decisionNote: 'Verified on-site follow-up photo and property manager sign-off.'
    });
    assert.equal(excApproved.status, 'approved');

    const closedByException = await closeVerifiedComplaint(executor, manager, {
      complaintId: intake.complaintId,
      expectedVersion: reopened.complaintVersion,
      summaryNote: 'Closed via approved manager exception after on-site follow-up inspection.',
      exceptionApprovalId: excApproved.approvalId,
      idempotencyKey: 'close:e2e:final2'
    });
    assert.equal(closedByException.complaintStatus, 'closed');
    assert.equal(closedByException.verificationPathway, 'approved_manager_exception');

    // 6. Real-DB Manager Operational Reports (open cases, resolution time, SLA, exceptions; zero finance fields!)
    const report = await getManagerOperationalReports(executor, manager);
    assert.equal(report.financeScopeStatus, 'deferred_by_owner');
    assert.equal(report.overview.total_cases, 3); // 2 seeded + 1 new
    assert.equal(report.overview.closed_cases, 1);
    assert.equal(report.overview.open_cases, 2);
    assert.equal(report.overview.reopened_cases_count, 1);
    assert.equal(report.overview.sla_met_closures, 1);
    assert.equal(report.derivedMetrics.slaCompliancePct, 100);
    assert.ok(report.byCategory.some((row) => row.category === 'water_leak' && row.closed_cases === 1));
    assert.equal(report.recentClosures.length, 1);

    const csv = formatOperationalReportCsv(report);
    assert.match(csv, /^category,total_cases,open_cases,closed_cases,escalated_cases,avg_resolution_minutes,sla_met_count,sla_missed_count/);
    assert.match(csv, /water_leak,/);
    assert.equal(/invoice|payment|amount|eur|spend/i.test(csv), false, 'CSV must stay strictly non-financial');
  } finally {
    await executor.close();
  }
});
