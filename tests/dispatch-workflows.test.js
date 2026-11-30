import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import {
  applyMigrations,
  createPgliteExecutor,
  createPlatformFoundation,
  loadMigrationFiles,
  resolveActorMembership,
  seedDualOrganizationFixtures,
  SYNTHETIC_SEED_IDS,
  submitStructuredIntake,
  selectEligibleContractorsForComplaint,
  createWorkOrderAndSendOffer,
  respondToWorkOrderOffer,
  manageAppointment,
  advanceWorkOrderExecution,
  escalateDispatchException,
  listContractorJobInbox,
  listManagerExceptionQueue,
  replayDeadLetterWorkflow,
  executeContractorDispatchWorkflow,
  reconcileOutboxToInngest,
  resumeInterruptedWorkflows
} from '../src/index.ts';
import { createApp } from '../server/app.js';
import { openDatabase } from '../server/database.js';

async function setupDispatchPostgres() {
  const executor = createPgliteExecutor(new PGlite());
  await applyMigrations(executor, { targetEnv: 'local' });
  await seedDualOrganizationFixtures(executor);
  await executor.query(`UPDATE public.contractor_availability SET
    starts_at=starts_at + (now()-timestamptz '2026-11-29T10:00:00Z'),
    ends_at=ends_at + (now()-timestamptz '2026-11-29T10:00:00Z')`);
  // Keep the seeded booking at the same distance from the availability slots.
  await executor.query(`UPDATE public.appointments SET
    starts_at=starts_at + (now()-timestamptz '2026-11-29T10:00:00Z'),
    ends_at=ends_at + (now()-timestamptz '2026-11-29T10:00:00Z')`);
  return executor;
}

function createMockFoundation() {
  return createPlatformFoundation({
    APP_ENV: 'local',
    INNGEST_PROVIDER_MODE: 'mock',
    AUTONOMY_MAX_PREAUTH_MAINTENANCE_CENTS: '0'
  });
}

test('migration 0006 upgrades an existing 0001..0005 database cleanly and enforces least-privilege RLS', async () => {
  const all = loadMigrationFiles();
  assert.ok(all.length >= 6);
  const executor = createPgliteExecutor(new PGlite());
  try {
    await applyMigrations(executor, { upToMigrationId: all[4].id, targetEnv: 'local' });
    await seedDualOrganizationFixtures(executor);
    const upgrade = await applyMigrations(executor, { upToMigrationId: all[5].id, targetEnv: 'local' });
    assert.deepEqual(upgrade.applied, [all[5].id]);
    assert.equal(upgrade.ledger.length, 6);

    const a = SYNTHETIC_SEED_IDS.orgAlpha;
    const b = SYNTHETIC_SEED_IDS.orgBeta;

    // Seeded work order preserved and contractor 1 sees only own work order (access instructions masked by default)
    const c1Inbox = await listContractorJobInbox(executor, a.contractor1UserId);
    assert.equal(c1Inbox.workOrders.length, 1);
    assert.equal(c1Inbox.workOrders[0].visible_access_instructions, null);

    // Contractor 2 (unassigned, unoffered) and Org Beta contractor see zero Org Alpha work orders
    const c2Inbox = await listContractorJobInbox(executor, a.contractor2UserId);
    assert.equal(c2Inbox.workOrders.length, 0);
    const betaInbox = await listContractorJobInbox(executor, b.contractor1UserId);
    assert.equal(betaInbox.workOrders.every((w) => w.organization_id === b.id), true);
  } finally {
    await executor.close();
  }
});

test('approved contractor selection enforces vendor list, trade, postal area, insurance, qualifications, budget, and verified availability', async () => {
  const executor = await setupDispatchPostgres();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  try {
    const tenant2 = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    assert.ok(tenant2);

    const intake = await submitStructuredIntake(executor, tenant2, {
      channel: 'web_text',
      language: 'de',
      title: 'Waschbecken Abfluss tropft',
      symptoms: 'Der Siphon unter dem Waschbecken tropft leicht.',
      onsetDescription: 'Seit heute Morgen',
      locationInUnit: 'Badezimmer',
      accessPreferences: 'Werktags zwischen 08:00 und 13:00',
      duplicateAction: 'create_new',
      idempotencyKey: 'dispatch:sel:c1'
    });
    assert.equal(intake.ok, true);

    // Add 4 synthetic contractors in Org Alpha testing every rejection filter
    const unapprovedUser = '11111111-1111-4111-8111-000000000011';
    const outOfAreaUser = '11111111-1111-4111-8111-000000000012';
    const expiredInsUser = '11111111-1111-4111-8111-000000000013';
    const noSlotsUser = '11111111-1111-4111-8111-000000000014';

    const unapprovedCid = '11111111-1111-4111-8111-400000000011';
    const outOfAreaCid = '11111111-1111-4111-8111-400000000012';
    const expiredInsCid = '11111111-1111-4111-8111-400000000013';
    const noSlotsCid = '11111111-1111-4111-8111-400000000014';

    await executor.query(
      `INSERT INTO public.profiles (id, email, username, full_name)
       VALUES
         ($1, 'unapproved@alpenblick.test', 'alpha_unapp', 'Unapproved Plumber'),
         ($2, 'munich@alpenblick.test', 'alpha_munich', 'Munich Plumber'),
         ($3, 'expired@alpenblick.test', 'alpha_expins', 'Expired Insurance Plumber'),
         ($4, 'noslots@alpenblick.test', 'alpha_noslots', 'No Availability Plumber')`,
      [unapprovedUser, outOfAreaUser, expiredInsUser, noSlotsUser]
    );
    await executor.query(
      `INSERT INTO public.memberships (organization_id, user_id, role, status)
       VALUES
         ($1, $2, 'contractor', 'active'),
         ($1, $3, 'contractor', 'active'),
         ($1, $4, 'contractor', 'active'),
         ($1, $5, 'contractor', 'active')`,
      [a.id, unapprovedUser, outOfAreaUser, expiredInsUser, noSlotsUser]
    );
    await executor.query(
      `INSERT INTO public.contractors (id, organization_id, user_id, company_name, is_approved, service_postal_prefixes, insurance_verified_until, qualification_metadata)
       VALUES
         ($1, $2, $3, 'Unapproved Rohr GmbH', false, ARRAY['101'], '2027-12-31T00:00:00Z', '{}'::jsonb),
         ($4, $2, $5, 'München Sanitär GmbH', true, ARRAY['803'], '2027-12-31T00:00:00Z', '{}'::jsonb),
         ($6, $2, $7, 'Alte Police Sanitär GmbH', true, ARRAY['101'], '2025-01-01T00:00:00Z', '{}'::jsonb),
         ($8, $2, $9, 'Ausgebucht Sanitär GmbH', true, ARRAY['101'], '2027-12-31T00:00:00Z', '{}'::jsonb)`,
      [
        unapprovedCid, a.id, unapprovedUser,
        outOfAreaCid, outOfAreaUser,
        expiredInsCid, expiredInsUser,
        noSlotsCid, noSlotsUser
      ]
    );
    await executor.query(
      `INSERT INTO public.contractor_skills (organization_id, contractor_id, trade, is_primary, max_preauthorized_cents)
       VALUES
         ($1, $2, 'plumbing', true, 0),
         ($1, $3, 'plumbing', true, 0),
         ($1, $4, 'plumbing', true, 0),
         ($1, $5, 'plumbing', true, 0)`,
      [a.id, unapprovedCid, outOfAreaCid, expiredInsCid, noSlotsCid]
    );
    await executor.query(
      `INSERT INTO public.contractor_availability (organization_id, contractor_id, starts_at, ends_at, status)
       VALUES
         ($1, $2, (now() + interval '94 hours'), (now() + interval '96 hours'), 'available'),
         ($1, $3, (now() + interval '94 hours'), (now() + interval '96 hours'), 'available'),
         ($1, $4, (now() + interval '94 hours'), (now() + interval '96 hours'), 'available')`,
      [a.id, unapprovedCid, outOfAreaCid, expiredInsCid]
    );

    const selection = await selectEligibleContractorsForComplaint(executor, {
      organizationId: a.id,
      complaintId: intake.complaintId,
      trade: 'plumbing',
      requestedPreauthorizedCents: 0,
      now: new Date()
    });

    // Strictly ONE approved contractor matches (Brandt Sanitär GmbH from seed)
    assert.equal(selection.candidates.length, 1);
    assert.equal(selection.candidates[0].contractorId, a.contractor1Id);
    assert.ok(selection.candidates[0].nextVerifiedSlot.slotId);

    const reasons = new Map(selection.rejected.map((r) => [r.contractorId, r.reasonCode]));
    assert.equal(reasons.get(unapprovedCid), 'unapproved');
    assert.equal(reasons.get(a.contractor2Id), 'missing_trade');
    assert.equal(reasons.get(outOfAreaCid), 'out_of_service_area');
    assert.equal(reasons.get(expiredInsCid), 'insurance_expired');
    assert.equal(reasons.get(noSlotsCid), 'no_verified_availability');

    // Requesting spend above policy budget (0c) marks budgetExceeded and returns 0 eligible contractors
    const overBudget = await selectEligibleContractorsForComplaint(executor, {
      organizationId: a.id,
      complaintId: intake.complaintId,
      trade: 'plumbing',
      requestedPreauthorizedCents: 25000,
      now: new Date()
    });
    assert.equal(overBudget.budgetExceeded, true);
    assert.equal(overBudget.candidates.length, 0);
  } finally {
    await executor.close();
  }
});

test('end-to-end durable offer -> accept -> reschedule -> confirm -> least-privilege access -> completion evidence -> resolve', async () => {
  const executor = await setupDispatchPostgres();
  const foundation = createMockFoundation();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  try {
    const tenant2 = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    assert.ok(tenant2);

    // Give unit2 real access notes so we can prove least-privilege visibility unlock/revoke!
    await executor.query(
      `UPDATE public.units SET access_notes = 'Klingel Klein 3. OG, Hinterhof Schlüsselbox #442' WHERE id = $1::uuid`,
      [a.unit2Id]
    );
    // Add a second verified slot for Contractor 1 so we can test rescheduling cleanly
    const secondSlotRes = await executor.query(
      `INSERT INTO public.contractor_availability (organization_id, contractor_id, starts_at, ends_at, status)
       VALUES ($1::uuid, $2::uuid, (now() + interval '120 hours'), (now() + interval '122 hours'), 'available')
       RETURNING id`,
      [a.id, a.contractor1Id]
    );
    const secondSlotId = secondSlotRes.rows[0].id;

    // 1. Tenant files complete routine complaint -> commits 'complaint.ready_for_dispatch' to transactional_outbox
    const intake = await submitStructuredIntake(executor, tenant2, {
      channel: 'web_text',
      language: 'de',
      title: 'Küchenwasserhahn tropft',
      symptoms: 'Der Wasserhahn in der Küche tropft regelmäßig.',
      onsetDescription: 'Seit vorgestern',
      locationInUnit: 'Küche',
      accessPreferences: 'Vormittags 09-12 Uhr',
      duplicateAction: 'create_new',
      idempotencyKey: 'dispatch:e2e:c1'
    });
    assert.equal(intake.ok, true);
    assert.equal(intake.status, 'awaiting_assignment');

    // 2. Reconcile committed outbox to Inngest adapter
    const bridgeReport = await reconcileOutboxToInngest(executor, foundation.adapters.inngest, {
      workerId: 'test-bridge-1'
    });
    assert.ok(bridgeReport.publishedCount >= 1);
    const dispatchedEvt = bridgeReport.forwardedEvents.find(
      (e) => e.outboxEventName === 'complaint.ready_for_dispatch'
    );
    assert.ok(dispatchedEvt);
    assert.equal(dispatchedEvt.inngestEventName, 'poppy/complaint.ready_for_dispatch');
    assert.match(String(dispatchedEvt.externalReference), /mock:inngest:evt:/);

    // 3. Run durable dispatch workflow: offer -> accept -> reschedule -> tenant confirm
    let capturedOfferId = null;
    let capturedWorkOrderId = null;
    let capturedInitialApptId = null;
    let capturedRescheduledApptId = null;

    const driver = {
      async run(_id, fn) {
        return fn();
      },
      async waitForEvent(stepId, opts) {
        if (opts.event === 'poppy/dispatch.offer_responded') {
          const inboxBeforeAccept = await listContractorJobInbox(executor, a.contractor1UserId);
          const pendingOffer = inboxBeforeAccept.pendingOffers[0];
          assert.ok(pendingOffer, 'Contractor must receive in-app job offer');
          capturedOfferId = pendingOffer.offer_id;
          capturedWorkOrderId = pendingOffer.work_order_id;

          // Least-privilege check: unit details & access instructions MUST be NULL while offered!
          const woViewOffered = inboxBeforeAccept.workOrders.find((w) => w.work_order_id === capturedWorkOrderId);
          assert.ok(woViewOffered);
          assert.equal(woViewOffered.unit_code, null);
          assert.equal(woViewOffered.visible_access_instructions, null);

          const accepted = await respondToWorkOrderOffer(executor, {
            organizationId: a.id,
            offerId: capturedOfferId,
            actorUserId: a.contractor1UserId,
            actorType: 'contractor',
            decision: 'accept',
            expectedWorkOrderVersion: Number(pendingOffer.work_order_version),
            idempotencyKey: 'e2e:accept:1'
          });
          assert.equal(accepted.offerStatus, 'accepted');
          assert.equal(accepted.workOrderStatus, 'accepted');
          assert.ok(accepted.appointmentId);
          capturedInitialApptId = accepted.appointmentId;

          // Least-privilege check: STILL hidden until tenant confirms!
          const inboxAfterAccept = await listContractorJobInbox(executor, a.contractor1UserId);
          const woViewAccepted = inboxAfterAccept.workOrders.find((w) => w.work_order_id === capturedWorkOrderId);
          assert.equal(woViewAccepted.visible_access_instructions, null);

          return {
            name: opts.event,
            data: {
              offerId: capturedOfferId,
              decision: 'accepted',
              appointmentId: capturedInitialApptId
            }
          };
        }

        if (opts.event === 'poppy/appointment.tenant_responded' && stepId.endsWith('-c1')) {
          // Tenant requests reschedule to second verified slot
          const resched = await manageAppointment(executor, {
            organizationId: a.id,
            appointmentId: capturedInitialApptId,
            actorUserId: a.tenant2UserId,
            actorType: 'tenant',
            action: 'reschedule',
            expectedAppointmentVersion: 1,
            newAvailabilitySlotId: secondSlotId,
            reason: 'Prefer Thursday morning slot',
            idempotencyKey: 'e2e:resched:1'
          });
          assert.equal(resched.appointmentStatus, 'rescheduled');
          assert.ok(resched.newAppointmentId);
          capturedRescheduledApptId = resched.newAppointmentId;

          // Contractor confirms rescheduled slot too (already proposed by tenant) -> tenant/manager confirms
          await executor.query(
            `UPDATE public.appointments SET contractor_confirmed_at = now() WHERE id = $1::uuid`,
            [capturedRescheduledApptId]
          );

          return {
            name: opts.event,
            data: {
              appointmentId: capturedInitialApptId,
              newAppointmentId: capturedRescheduledApptId,
              action: 'rescheduled'
            }
          };
        }

        if (opts.event === 'poppy/appointment.tenant_responded' && stepId.endsWith('-c2')) {
          const confirmed = await manageAppointment(executor, {
            organizationId: a.id,
            appointmentId: capturedRescheduledApptId,
            actorUserId: a.tenant2UserId,
            actorType: 'tenant',
            action: 'confirm',
            expectedAppointmentVersion: 1,
            idempotencyKey: 'e2e:confirm:2'
          });
          assert.equal(confirmed.appointmentStatus, 'confirmed');
          assert.equal(confirmed.workOrderStatus, 'scheduled');
          assert.equal(confirmed.complaintStatus, 'scheduled');
          return {
            name: opts.event,
            data: {
              appointmentId: capturedRescheduledApptId,
              action: 'confirmed'
            }
          };
        }

        return null;
      }
    };

    const wfOutcome = await executeContractorDispatchWorkflow(
      { executor, foundation },
      {
        organizationId: a.id,
        complaintId: intake.complaintId,
        suggestedTrade: 'plumbing',
        idempotencyKey: 'wf-e2e-1',
        correlationId: 'corr-wf-e2e-1',
        externalRunId: 'inngest:run:e2e-1',
        now: () => new Date()
      },
      driver
    );

    assert.equal(wfOutcome.outcome, 'scheduled');
    assert.equal(wfOutcome.workOrderId, capturedWorkOrderId);
    assert.equal(wfOutcome.appointmentId, capturedRescheduledApptId);

    // Duplicate event replay produces ONE logical workflow execution
    const duplicateReplay = await executeContractorDispatchWorkflow(
      { executor, foundation },
      {
        organizationId: a.id,
        complaintId: intake.complaintId,
        suggestedTrade: 'plumbing',
        idempotencyKey: 'wf-e2e-1',
        correlationId: 'corr-wf-e2e-dup',
        externalRunId: 'inngest:run:e2e-dup'
      },
      driver
    );
    assert.equal(duplicateReplay.outcome, 'deduplicated');
    assert.equal(duplicateReplay.workOrderId, capturedWorkOrderId);

    // Least-privilege check: NOW access instructions ARE visible strictly to assigned Contractor 1!
    const inboxScheduled = await listContractorJobInbox(executor, a.contractor1UserId);
    const woScheduled = inboxScheduled.workOrders.find((w) => w.work_order_id === capturedWorkOrderId);
    assert.match(String(woScheduled.visible_access_instructions), /Schlüsselbox #442/);

    // 4. Contractor starts work -> submits completion evidence -> access instructions automatically revoked!
    const started = await advanceWorkOrderExecution(executor, {
      organizationId: a.id,
      workOrderId: capturedWorkOrderId,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      action: 'start_work',
      expectedWorkOrderVersion: Number(woScheduled.work_order_version),
      idempotencyKey: 'e2e:start:1'
    });
    assert.equal(started.workOrderStatus, 'in_progress');
    assert.equal(started.complaintStatus, 'in_progress');

    const sampleEvidenceBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString('base64');
    const submitted = await advanceWorkOrderExecution(executor, {
      organizationId: a.id,
      workOrderId: capturedWorkOrderId,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      action: 'submit_completion',
      expectedWorkOrderVersion: started.workOrderVersion,
      summary: 'Replaced worn cartridge seal and verified zero dripping under full pressure.',
      evidenceFile: { mimeType: 'image/jpeg', dataBase64: sampleEvidenceBase64 },
      idempotencyKey: 'e2e:complete:1'
    });
    assert.equal(submitted.workOrderStatus, 'awaiting_verification');
    assert.equal(submitted.complaintStatus, 'awaiting_verification');
    assert.ok(submitted.attachmentId);

    // Access instructions MUST be revoked again once work finishes!
    const inboxDone = await listContractorJobInbox(executor, a.contractor1UserId);
    const woDone = inboxDone.workOrders.find((w) => w.work_order_id === capturedWorkOrderId);
    assert.equal(woDone.visible_access_instructions, null);

    // Contractor CANNOT self-resolve own work order
    await assert.rejects(
      () =>
        advanceWorkOrderExecution(executor, {
          organizationId: a.id,
          workOrderId: capturedWorkOrderId,
          actorUserId: a.contractor1UserId,
          actorType: 'contractor',
          action: 'mark_resolved',
          expectedWorkOrderVersion: submitted.workOrderVersion,
          idempotencyKey: 'e2e:self-resolve:blocked'
        }),
      /Forbidden/i
    );

    // Tenant verifies completion -> resolved
    const resolved = await advanceWorkOrderExecution(executor, {
      organizationId: a.id,
      workOrderId: capturedWorkOrderId,
      actorUserId: a.tenant2UserId,
      actorType: 'tenant',
      action: 'mark_resolved',
      expectedWorkOrderVersion: submitted.workOrderVersion,
      summary: 'Confirmed fixed, no dripping.',
      idempotencyKey: 'e2e:resolve:1'
    });
    assert.equal(resolved.workOrderStatus, 'resolved');
    assert.equal(resolved.complaintStatus, 'resolved');
  } finally {
    await executor.close();
  }
});

test('forced timeout & decline fallback escalate to Manager Exception Queue without fabricating appointments; cancel & no-show handled safely', async () => {
  const executor = await setupDispatchPostgres();
  const foundation = createMockFoundation();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  try {
    const tenant2 = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    assert.ok(tenant2);

    // Add a 2nd approved plumber with verified slot so round 1 times out and round 2 declines!
    const backupUser = '11111111-1111-4111-8111-000000000021';
    const backupCid = '11111111-1111-4111-8111-400000000021';
    await executor.query(
      `INSERT INTO public.profiles (id, email, username, full_name)
       VALUES ($1, 'plumber2@alpenblick.test', 'alpha_plumber2', 'Backup Plumber')`,
      [backupUser]
    );
    await executor.query(
      `INSERT INTO public.memberships (organization_id, user_id, role, status)
       VALUES ($1, $2, 'contractor', 'active')`,
      [a.id, backupUser]
    );
    await executor.query(
      `INSERT INTO public.contractors (id, organization_id, user_id, company_name, is_approved, service_postal_prefixes, insurance_verified_until)
       VALUES ($1, $2, $3, 'Zweiter Sanitär GmbH', true, ARRAY['101'], '2027-12-31T00:00:00Z')`,
      [backupCid, a.id, backupUser]
    );
    await executor.query(
      `INSERT INTO public.contractor_skills (organization_id, contractor_id, trade, is_primary, max_preauthorized_cents)
       VALUES ($1, $2, 'plumbing', true, 0)`,
      [a.id, backupCid]
    );
    await executor.query(
      `INSERT INTO public.contractor_availability (organization_id, contractor_id, starts_at, ends_at, status)
       VALUES ($1, $2, (now() + interval '51 hours'), (now() + interval '53 hours'), 'available')`,
      [a.id, backupCid]
    );

    const intake = await submitStructuredIntake(executor, tenant2, {
      channel: 'web_text',
      language: 'en',
      title: 'Bathroom sink drain slow',
      symptoms: 'Water drains very slowly in the bathroom sink.',
      onsetDescription: 'Since yesterday',
      locationInUnit: 'Bathroom',
      accessPreferences: 'Any afternoon',
      duplicateAction: 'create_new',
      idempotencyKey: 'dispatch:timeout:c1'
    });
    assert.equal(intake.ok, true);

    const outcome = await executeContractorDispatchWorkflow(
      { executor, foundation },
      {
        organizationId: a.id,
        complaintId: intake.complaintId,
        suggestedTrade: 'plumbing',
        idempotencyKey: 'wf-timeout-1',
        correlationId: 'corr-timeout-1',
        externalRunId: 'inngest:run:timeout-1',
        offerTimeout: '15m',
        maxOfferAttempts: 3,
        now: () => new Date()
      },
      {
        async run(_id, fn) {
          return fn();
        },
        async waitForEvent(stepId, opts) {
          if (stepId === 'wait-offer-round-1') {
            // Forced timeout on Contractor 1!
            return null;
          }
          if (stepId === 'wait-offer-round-2') {
            // Contractor 2 declines!
            const inbox2 = await listContractorJobInbox(executor, backupUser);
            const offer2 = inbox2.pendingOffers[0];
            assert.ok(offer2);
            await respondToWorkOrderOffer(executor, {
              organizationId: a.id,
              offerId: offer2.offer_id,
              actorUserId: backupUser,
              actorType: 'contractor',
              decision: 'decline',
              expectedWorkOrderVersion: Number(offer2.work_order_version),
              declineReason: 'Crew fully booked on emergency call',
              idempotencyKey: 'timeout-test:decline:2'
            });
            return {
              name: opts.event,
              data: { offerId: offer2.offer_id, decision: 'declined' }
            };
          }
          return null;
        }
      }
    );

    assert.equal(outcome.outcome, 'escalated');
    assert.ok(outcome.approvalId);

    // Zero appointments fabricated!
    const appts = await executor.query(
      'SELECT * FROM public.appointments WHERE complaint_id = $1::uuid',
      [intake.complaintId]
    );
    assert.equal(appts.rows.length, 0);

    // Manager Exception Queue received the escalation!
    const exceptions = await listManagerExceptionQueue(executor, a.managerUserId);
    assert.ok(exceptions.some((e) => e.approval_id === outcome.approvalId && e.complaint_id === intake.complaintId));

    // Also verify no-show & cancel on seeded appointment1
    const noShow = await manageAppointment(executor, {
      organizationId: a.id,
      appointmentId: a.appointment1Id,
      actorUserId: a.tenant1UserId,
      actorType: 'tenant',
      action: 'no_show',
      expectedAppointmentVersion: 1,
      reason: 'Contractor did not arrive within confirmed window',
      idempotencyKey: 'noshow:seed:1'
    });
    assert.equal(noShow.appointmentStatus, 'no_show');
    assert.equal(noShow.workOrderStatus, 'escalated');
    assert.ok(noShow.escalationApprovalId);
  } finally {
    await executor.close();
  }
});

test('concurrent bookings cannot double-assign a work order or double-book a contractor slot', async () => {
  const executor = await setupDispatchPostgres();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  try {
    const tenant2 = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    assert.ok(tenant2);

    // Create two separate complaints ready for plumbing dispatch
    const cA = await submitStructuredIntake(executor, tenant2, {
      channel: 'web_text',
      language: 'en',
      title: 'Tap leak A',
      symptoms: 'Tap leaking steadily in utility room.',
      onsetDescription: 'Today',
      locationInUnit: 'Utility room',
      accessPreferences: 'Morning',
      duplicateAction: 'create_new',
      idempotencyKey: 'race:cA'
    });
    const cB = await submitStructuredIntake(executor, tenant2, {
      channel: 'web_text',
      language: 'en',
      title: 'Tap leak B',
      symptoms: 'Second pipe fitting dripping under sink.',
      onsetDescription: 'Today',
      locationInUnit: 'Guest bath',
      accessPreferences: 'Morning',
      duplicateAction: 'create_new',
      idempotencyKey: 'race:cB'
    });

    const slotRes = await executor.query(
      `SELECT id FROM public.contractor_availability
       WHERE organization_id = $1::uuid AND contractor_id = $2::uuid AND status = 'available'
       LIMIT 1`,
      [a.id, a.contractor1Id]
    );
    const sharedSlotId = slotRes.rows[0].id;
    const expiresAtIso = new Date(Date.now() + 3_600_000).toISOString();

    // Offer the EXACT SAME contractor availability slot on two different work orders
    const offerA = await createWorkOrderAndSendOffer(executor, {
      organizationId: a.id,
      complaintId: cA.complaintId,
      trade: 'plumbing',
      scopeSummary: 'Fix utility tap leak',
      contractorId: a.contractor1Id,
      availabilitySlotId: sharedSlotId,
      offerRound: 1,
      expiresAtIso,
      workOrderIdempotencyKey: `wo:race:${cA.complaintId}`,
      offerIdempotencyKey: `offer:race:${cA.complaintId}`,
      correlationId: 'corr-race-A'
    });
    const offerB = await createWorkOrderAndSendOffer(executor, {
      organizationId: a.id,
      complaintId: cB.complaintId,
      trade: 'plumbing',
      scopeSummary: 'Fix guest bath fitting',
      contractorId: a.contractor1Id,
      availabilitySlotId: sharedSlotId,
      offerRound: 1,
      expiresAtIso,
      workOrderIdempotencyKey: `wo:race:${cB.complaintId}`,
      offerIdempotencyKey: `offer:race:${cB.complaintId}`,
      correlationId: 'corr-race-B'
    });

    // Fire BOTH booking acceptances concurrently!
    const [resA, resB] = await Promise.allSettled([
      respondToWorkOrderOffer(executor, {
        organizationId: a.id,
        offerId: offerA.offerId,
        actorUserId: a.contractor1UserId,
        actorType: 'contractor',
        decision: 'accept',
        expectedWorkOrderVersion: offerA.workOrderVersion,
        availabilitySlotId: sharedSlotId,
        idempotencyKey: 'race:accept:A'
      }),
      respondToWorkOrderOffer(executor, {
        organizationId: a.id,
        offerId: offerB.offerId,
        actorUserId: a.contractor1UserId,
        actorType: 'contractor',
        decision: 'accept',
        expectedWorkOrderVersion: offerB.workOrderVersion,
        availabilitySlotId: sharedSlotId,
        idempotencyKey: 'race:accept:B'
      })
    ]);

    const successes = [resA, resB].filter((r) => r.status === 'fulfilled');
    const failures = [resA, resB].filter((r) => r.status === 'rejected');
    assert.equal(successes.length, 1, 'Exactly ONE concurrent booking must succeed');
    assert.equal(failures.length, 1, 'Second concurrent booking on same slot MUST fail');
    assert.match(String(failures[0].reason), /conflict|not available|overlapping/i);

    // Verify DB physically holds strictly 1 appointment for that slot!
    const bookedAppts = await executor.query(
      `SELECT id FROM public.appointments WHERE availability_slot_id = $1::uuid AND status IN ('proposed', 'confirmed')`,
      [sharedSlotId]
    );
    assert.equal(bookedAppts.rows.length, 1);

    // Cancel winning appointment and verify slot is cleanly released back to 'available'
    const winner = successes[0].value;
    const cancelled = await manageAppointment(executor, {
      organizationId: a.id,
      appointmentId: winner.appointmentId,
      actorUserId: a.managerUserId,
      actorType: 'manager',
      action: 'cancel',
      expectedAppointmentVersion: 1,
      reason: 'Re-assigning slot',
      idempotencyKey: 'race:cancel:winner'
    });
    assert.equal(cancelled.appointmentStatus, 'cancelled');
    const slotAfterCancel = await executor.query(
      'SELECT status FROM public.contractor_availability WHERE id = $1::uuid',
      [sharedSlotId]
    );
    assert.equal(slotAfterCancel.rows[0].status, 'available');
  } finally {
    await executor.close();
  }
});

test('restart resumes interrupted durable workflow from checkpoint, dead-letter recovery replays, and /api/inngest enforces signed requests', async () => {
  const executor = await setupDispatchPostgres();
  const foundation = createMockFoundation();
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  let server;
  let automation;
  const sqliteDb = openDatabase({ DB_PATH: ':memory:' });
  try {
    const tenant2 = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    const manager = await resolveActorMembership(executor, a.managerUserId, a.id);
    assert.ok(tenant2 && manager);

    // 1. Crash/restart durability test
    const intake = await submitStructuredIntake(executor, tenant2, {
      channel: 'web_text',
      language: 'de',
      title: 'Dusche tropft',
      symptoms: 'Der Duschkopf tropft ununterbrochen nach dem Zudrehen.',
      onsetDescription: 'Seit gestern',
      locationInUnit: 'Bad',
      accessPreferences: 'Morgens ab 08:00',
      duplicateAction: 'create_new',
      idempotencyKey: 'restart:c1'
    });
    assert.equal(intake.ok, true);

    // Simulate process crash right while waiting for contractor offer response
    await assert.rejects(
      () =>
        executeContractorDispatchWorkflow(
          { executor, foundation },
          {
            organizationId: a.id,
            complaintId: intake.complaintId,
            suggestedTrade: 'plumbing',
            idempotencyKey: 'wf-restart-1',
            correlationId: 'corr-restart-1',
            externalRunId: 'inngest:run:restart-1',
            now: () => new Date()
          },
          {
            async run(_id, fn) {
              return fn();
            },
            async waitForEvent() {
              throw new Error('SIMULATED_SERVER_CRASH_MID_WAIT');
            }
          }
        ),
      /SIMULATED_SERVER_CRASH_MID_WAIT/
    );

    // While server is restarted, contractor accepts and tenant confirms in Postgres
    const inbox = await listContractorJobInbox(executor, a.contractor1UserId);
    assert.equal(inbox.pendingOffers.length, 1);
    const offer = inbox.pendingOffers[0];
    const accepted = await respondToWorkOrderOffer(executor, {
      organizationId: a.id,
      offerId: offer.offer_id,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      decision: 'accept',
      expectedWorkOrderVersion: Number(offer.work_order_version),
      idempotencyKey: 'restart:accept:1'
    });
    await manageAppointment(executor, {
      organizationId: a.id,
      appointmentId: accepted.appointmentId,
      actorUserId: a.tenant2UserId,
      actorType: 'tenant',
      action: 'confirm',
      expectedAppointmentVersion: 1,
      idempotencyKey: 'restart:confirm:1'
    });

    // Server boots back up -> resumes interrupted workflow cleanly from durable Postgres checkpoint!
    const recovery = await resumeInterruptedWorkflows(
      executor,
      foundation,
      () => ({
        async run(_id, fn) {
          return fn();
        },
        async waitForEvent() {
          return null;
        }
      }),
      { organizationId: a.id, now: () => new Date(Date.now() + 300000) }
    );
    assert.equal(recovery.scannedCount, 1);
    assert.equal(recovery.resumedCount, 1);
    assert.equal(recovery.outcomes[0].outcome, 'scheduled');

    // Verify strictly 1 offer was EVER created for that work order (no duplicate offer after restart!)
    const offerCountRes = await executor.query(
      'SELECT count(*)::integer AS cnt FROM public.work_order_offers WHERE complaint_id = $1::uuid',
      [intake.complaintId]
    );
    assert.equal(Number(offerCountRes.rows[0].cnt), 1);

    // 2. Dead-letter recording + manager replay recovery
    const dlEsc = await escalateDispatchException(executor, {
      organizationId: a.id,
      complaintId: a.complaint2Id,
      approvalType: 'manual_escalation',
      reason: 'Simulated exhausted Inngest retries',
      eventName: 'complaint.ready_for_dispatch',
      attempts: 5,
      idempotencyKey: 'dl:test:1',
      correlationId: 'corr-dl-1',
      recordDeadLetter: true
    });
    assert.ok(dlEsc.deadLetterId);
    const mgrQueue = await listManagerExceptionQueue(executor, a.managerUserId);
    assert.ok(mgrQueue.some((e) => e.dead_letter_id === dlEsc.deadLetterId));

    const replayed = await replayDeadLetterWorkflow(executor, manager, dlEsc.deadLetterId, 'corr-dl-replay');
    assert.equal(replayed.replayed, true);
    assert.ok(replayed.outboxEventId);

    const reconcileRes = await reconcileOutboxToInngest(executor, foundation.adapters.inngest, {
      workerId: 'test-dl-reconciler'
    });
    assert.ok(reconcileRes.publishedCount >= 1);

    // 3. Official Inngest Express `/api/inngest` endpoint enforces signed requests when signing key configured!
    const signingKey = 'signkey-test-0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'; // SYNTHETIC_TEST_SECRET
    const created = await createApp(
      {
        NODE_ENV: 'development',
        APP_ENV: 'staging',
        INNGEST_APP_ID: 'poppy-maintenance',
        INNGEST_EVENT_KEY: 'evtkey-test-synthetic-value',
        INNGEST_SIGNING_KEY: signingKey,
        POPPY_OFFICE_EMAIL: 'office@poppy.test'
      },
      { serverless: true, openDatabase: () => sqliteDb }
    );
    automation = created.automation;
    server = created.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    // 1) Unsigned GET introspection MUST be rejected (401) in cloud/staging signed mode
    const unsignedGet = await fetch(`${base}/api/inngest`);
    assert.equal(unsignedGet.status, 401);

    // 2) Forged x-inngest-signature MUST be rejected (401)
    const ts = String(Math.floor(Date.now() / 1000));
    const forgedGet = await fetch(`${base}/api/inngest`, {
      headers: { 'x-inngest-signature': `t=${ts}&s=${'0'.repeat(64)}` }
    });
    assert.equal(forgedGet.status, 401);

    // 3) Properly HMAC-SHA256 signed GET introspection succeeds without ever leaking the signing key
    const rawKeyHex = signingKey.replace(/^signkey-\w+-/, '');
    const validSig = createHmac('sha256', rawKeyHex).update(ts).digest('hex');
    const signedGet = await fetch(`${base}/api/inngest`, {
      headers: { 'x-inngest-signature': `t=${ts}&s=${validSig}` }
    });
    assert.equal(signedGet.status, 200);
    const introText = await signedGet.text();
    assert.equal(introText.includes(signingKey), false);
    assert.equal(introText.includes(rawKeyHex), false);
    const introJson = JSON.parse(introText);
    assert.equal(introJson.function_count, 4); // 3 durable workflows + 1 onFailure dead-letter handler
    assert.equal(introJson.has_signing_key, true);

    // 4) Unsigned POST invocation to /api/inngest MUST be rejected (401)
    const unsignedPost = await fetch(`${base}/api/inngest?fnId=poppy-contractor-dispatch-workflow`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: { name: 'poppy/complaint.ready_for_dispatch', data: {} } })
    });
    assert.equal(unsignedPost.status, 401);
  } finally {
    automation?.stop();
    if (server) await new Promise((resolve) => server.close(resolve));
    sqliteDb.close();
    await executor.close();
  }
});
