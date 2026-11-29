import test from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import WebSocket from 'ws';
import {
  applyMigrations,
  createPgliteExecutor,
  seedDualOrganizationFixtures,
  SYNTHETIC_SEED_IDS,
  resolveActorMembership,
  startAudioGatewayServer,
  signVoiceGatewayTicket,
  submitStructuredIntake,
  createWorkOrderAndSendOffer,
  respondToWorkOrderOffer,
  manageAppointment,
  advanceWorkOrderExecution,
  submitTenantVerificationOrFeedback,
  closeVerifiedComplaint,
  reopenOrDisputeComplaint,
  requestExceptionClosureApproval,
  approveExceptionClosure,
  createPlatformFoundation,
  executeGuardedTool,
  runSyntheticConcurrencyBenchmark
} from '../src/index.ts';

function createWsCollector(ws) {
  const buffered = [];
  const waiters = [];
  ws.on('message', (raw) => {
    const parsed = JSON.parse(String(raw));
    const idx = waiters.findIndex((w) => w.predicate(parsed));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(parsed);
    } else {
      buffered.push(parsed);
    }
  });
  return {
    waitFor(predicate, timeoutMs = 4000) {
      const hitIdx = buffered.findIndex(predicate);
      if (hitIdx >= 0) {
        return Promise.resolve(buffered.splice(hitIdx, 1)[0]);
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          predicate,
          resolve,
          timer: setTimeout(() => {
            const pos = waiters.indexOf(waiter);
            if (pos >= 0) waiters.splice(pos, 1);
            reject(new Error('Timed out waiting for WS message'));
          }, timeoutMs)
        };
        waiters.push(waiter);
      });
    }
  };
}

test('synthetic end-to-end lifecycle: DE/EN voice intake + interruption + outage fallback, emergency route, dispatch, completion, deferred finance rejection, closure & reopen', async () => {
  const executor = createPgliteExecutor(new PGlite());
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const foundation = createPlatformFoundation({ APP_ENV: 'local', GRADIUM_PROVIDER_MODE: 'mock' });
  let gateway;

  try {
    await applyMigrations(executor, { targetEnv: 'local' });
    await seedDualOrganizationFixtures(executor);

    const tenant = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    const manager = await resolveActorMembership(executor, a.managerUserId, a.id);
    assert.ok(tenant && manager);

    // 1. Voice Gateway with simulated Gradium TTS outage -> text fallback preserves confirmed complaint!
    let turnCalls = 0;
    let createdComplaintId = null;
    const flakyGradium = {
      ...foundation.adapters.gradium,
      enabled: true,
      async transcribeAudioBuffer() {
        return { text: 'Die Heizung im Schlafzimmer ist komplett ausgefallen seit heute Morgen.' };
      },
      async synthesizeWav() {
        throw new Error('Simulated Gradium TTS 503 outage');
      }
    };

    const secret = 'synthetic-lifecycle-signing-secret-0123456789';
    gateway = await startAudioGatewayServer({
      signingSecret: secret,
      gradium: flakyGradium,
      async onTurnTranscript({ text, language, turnId }) {
        turnCalls += 1;
        const intake = await submitStructuredIntake(executor, tenant, {
          channel: 'in_app_voice',
          language,
          title: 'Heizungsausfall Schlafzimmer',
          symptoms: text,
          onsetDescription: 'Seit heute Morgen',
          locationInUnit: 'Schlafzimmer',
          accessPreferences: 'Nachmittags',
          duplicateAction: 'create_new',
          idempotencyKey: `voice-e2e:${turnId}`
        });
        createdComplaintId = intake.complaintId;
        return {
          replyText: intake.userMessage,
          complaintId: intake.complaintId,
          referenceCode: intake.referenceCode
        };
      }
    });

    const { ticket } = signVoiceGatewayTicket(
      {
        sessionId: '44444444-4444-4444-8444-444444444444',
        organizationId: a.id,
        userId: a.tenant2UserId,
        username: 'tenant2_alp',
        role: 'tenant',
        calleeType: 'ai_agent',
        calleeUserId: null,
        language: 'de'
      },
      secret
    );
    const ws = new WebSocket(`${gateway.wsUrl}?ticket=${encodeURIComponent(ticket)}`);
    const collector = createWsCollector(ws);
    await new Promise((r) => ws.once('open', r));
    await collector.waitFor((m) => m.type === 'call.state' && m.status === 'active');

    // Commit DE voice turn -> triggers Gradium TTS outage fallback while preserving committed complaint!
    const fallbackPromise = collector.waitFor((m) => m.type === 'fallback.text_only');
    const replyPromise = collector.waitFor((m) => m.type === 'assistant.reply');
    ws.send(JSON.stringify({ type: 'audio.commit', turnId: 'turn-de-1', audioBase64: Buffer.from('wav').toString('base64') }));
    const fallbackEv = await fallbackPromise;
    const replyEv = await replyPromise;
    assert.ok(createdComplaintId);
    assert.ok(fallbackEv.confirmedComplaintIds.includes(createdComplaintId));
    assert.equal(replyEv.complaintId, createdComplaintId);

    // Duplicate turnId after interruption must NOT duplicate complaint creation
    ws.send(JSON.stringify({ type: 'turn.interrupt' }));
    await collector.waitFor((m) => m.type === 'turn.interrupted');
    ws.send(JSON.stringify({ type: 'text.fallback', turnId: 'turn-de-1', text: 'Duplicate interrupted turn' }));
    const dedupEv = await collector.waitFor((m) => m.type === 'turn.deduplicated');
    assert.equal(dedupEv.turnId, 'turn-de-1');
    assert.equal(turnCalls, 1);
    ws.close();

    // 2. Emergency EN route (gas hazard) routes directly to immediate emergency safety messaging
    const emergency = await submitStructuredIntake(executor, tenant, {
      channel: 'web_text',
      language: 'en',
      symptoms: 'Strong gas smell coming from the kitchen boiler right now!',
      onsetDescription: 'Just now',
      locationInUnit: 'Kitchen',
      duplicateAction: 'create_new',
      idempotencyKey: 'lifecycle:emergency-gas'
    });
    assert.equal(emergency.route, 'emergency');
    assert.equal(emergency.status, 'escalated');
    assert.match(emergency.userMessage, /112/);

    // 3. Routine dispatch -> contractor accept -> tenant confirm -> completion evidence
    const slotRes = await executor.query(
      `SELECT id FROM public.contractor_availability
       WHERE organization_id = $1::uuid AND contractor_id = $2::uuid AND status = 'available' LIMIT 1`,
      [a.id, a.contractor1Id]
    );
    // Add heating_hvac capability for contractor1 for this synthetic test
    await executor.query(
      `INSERT INTO public.contractor_skills (organization_id, contractor_id, trade, is_primary, max_preauthorized_cents)
       VALUES ($1::uuid, $2::uuid, 'heating_hvac', false, 50000)
       ON CONFLICT (organization_id, contractor_id, trade) DO NOTHING`,
      [a.id, a.contractor1Id]
    );
    const offer = await createWorkOrderAndSendOffer(executor, {
      organizationId: a.id,
      complaintId: createdComplaintId,
      trade: 'heating_hvac',
      scopeSummary: 'Bleed bedroom radiator and inspect thermostat valve',
      contractorId: a.contractor1Id,
      availabilitySlotId: slotRes.rows[0].id,
      offerRound: 1,
      expiresAtIso: new Date(Date.now() + 86_400_000).toISOString(),
      workOrderIdempotencyKey: `wo:life:${createdComplaintId}`,
      offerIdempotencyKey: `offer:life:${createdComplaintId}`,
      correlationId: 'corr-life'
    });
    const accepted = await respondToWorkOrderOffer(executor, {
      organizationId: a.id,
      offerId: offer.offerId,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      decision: 'accept',
      expectedWorkOrderVersion: offer.workOrderVersion,
      idempotencyKey: 'life:acc'
    });
    await manageAppointment(executor, {
      organizationId: a.id,
      appointmentId: accepted.appointmentId,
      actorUserId: a.tenant2UserId,
      actorType: 'tenant',
      action: 'confirm',
      expectedAppointmentVersion: 1,
      idempotencyKey: 'life:conf'
    });
    const woVer = await executor.query('SELECT version FROM public.work_orders WHERE id = $1::uuid', [offer.workOrderId]);
    await advanceWorkOrderExecution(executor, {
      organizationId: a.id,
      workOrderId: offer.workOrderId,
      actorUserId: a.contractor1UserId,
      actorType: 'contractor',
      action: 'submit_completion',
      expectedWorkOrderVersion: Number(woVer.rows[0].version),
      summary: 'Replaced stuck thermostatic pin; bedroom radiator heating evenly.',
      idempotencyKey: 'life:comp'
    });

    // 4. Deferred finance check: register_invoice tool strictly denied with FINANCE_DEFERRED
    const runRes = await executor.query(
      `INSERT INTO public.agent_runs (organization_id, complaint_id, actor_user_id, handler, model_name, policy_version, status, correlation_id, idempotency_key)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'operations', 'gemini-2.5-flash', 'test', 'running', 'corr-fin', 'run-fin-check')
       RETURNING id`,
      [a.id, createdComplaintId, a.managerUserId]
    );
    const invOutcome = await executeGuardedTool(
      {
        executor,
        foundation,
        actor: manager,
        agentRunId: runRes.rows[0].id,
        correlationId: 'corr-fin',
        runtimeSecrets: [],
        stepNumber: 1
      },
      'register_invoice',
      {
        workOrderId: offer.workOrderId,
        invoiceNumber: 'INV-DEFERRED-1',
        amountCents: 12000,
        currency: 'EUR'
      }
    );
    assert.equal(invOutcome.ok, false);
    assert.equal(invOutcome.reasonCode, 'FINANCE_DEFERRED');

    // 5. Tenant verifies -> atomic closure -> tenant reopens -> manager approved exception re-closes
    const v1 = await executor.query('SELECT version FROM public.complaints WHERE id = $1::uuid', [createdComplaintId]);
    await submitTenantVerificationOrFeedback(executor, tenant, {
      complaintId: createdComplaintId,
      action: 'verify_resolution',
      expectedVersion: Number(v1.rows[0].version),
      rating: 5,
      comment: 'Warm again!'
    });
    const v2 = await executor.query('SELECT version FROM public.complaints WHERE id = $1::uuid', [createdComplaintId]);
    const closed = await closeVerifiedComplaint(executor, manager, {
      complaintId: createdComplaintId,
      expectedVersion: Number(v2.rows[0].version),
      summaryNote: 'Heating verified warm by tenant.',
      idempotencyKey: 'life:close1'
    });
    assert.equal(closed.complaintStatus, 'closed');

    const reopened = await reopenOrDisputeComplaint(executor, tenant, {
      complaintId: createdComplaintId,
      expectedVersion: closed.complaintVersion,
      reason: 'Valve started ticking loudly overnight.',
      idempotencyKey: 'life:reopen1'
    });
    assert.equal(reopened.complaintStatus, 'escalated');

    const excReq = await requestExceptionClosureApproval(executor, manager, {
      complaintId: createdComplaintId,
      reason: 'Technician re-bled radiator on follow-up visit and tenant signed physical sheet.'
    });
    await approveExceptionClosure(executor, manager, {
      approvalId: excReq.approvalId,
      decisionNote: 'Signed paper confirmation archived.'
    });
    const reClosed = await closeVerifiedComplaint(executor, manager, {
      complaintId: createdComplaintId,
      expectedVersion: reopened.complaintVersion,
      summaryNote: 'Closed via approved follow-up exception.',
      exceptionApprovalId: excReq.approvalId,
      idempotencyKey: 'life:close2'
    });
    assert.equal(reClosed.complaintStatus, 'closed');
  } finally {
    if (gateway) await gateway.close();
    await executor.close();
  }
});

test('measurable pilot concurrency benchmark (20 concurrent synthetic lifecycles) meets all observed reliability gates', async () => {
  const result = await runSyntheticConcurrencyBenchmark(20);
  assert.equal(result.observed.totalAttempted, 20);
  assert.equal(result.observed.totalFailed, 0, `Benchmark failures: ${result.failures.join('; ')}`);
  assert.equal(result.observed.doubleBookingsObserved, 0);
  assert.equal(result.observed.duplicateClosuresObserved, 0);
  assert.equal(result.gates.allPassed, true, `Benchmark gate failure: ${JSON.stringify(result)}`);
});
