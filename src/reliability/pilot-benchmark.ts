import { performance } from 'node:perf_hooks';
import { PGlite } from '@electric-sql/pglite';
import { applyMigrations } from '../db/migrator.ts';
import { createPgliteExecutor } from '../db/client.ts';
import { resolveActorMembership } from '../db/queries.ts';
import { seedDualOrganizationFixtures, SYNTHETIC_SEED_IDS } from '../db/seed.ts';
import { submitStructuredIntake } from '../intake/service.ts';
import {
  advanceWorkOrderExecution,
  createWorkOrderAndSendOffer,
  manageAppointment,
  respondToWorkOrderOffer
} from '../dispatch/service.ts';
import { submitTenantVerificationOrFeedback } from '../portal/service.ts';
import { closeVerifiedComplaint } from '../closure/service.ts';

export interface PilotTargets {
  readonly lifecycleConcurrency: number;
  readonly minSuccessRatePct: number;
  readonly maxLifecycleP95Ms: number;
  readonly maxDoubleBookings: number;
  readonly maxDuplicateClosures: number;
}

export const MEASURABLE_PILOT_TARGETS: PilotTargets = {
  lifecycleConcurrency: 20,
  minSuccessRatePct: 100,
  maxLifecycleP95Ms: 5_000,
  maxDoubleBookings: 0,
  maxDuplicateClosures: 0
};

export interface ObservedBenchmarkResult {
  readonly measuredAt: string;
  readonly environment: 'local_pglite_pg19_synthetic';
  readonly targets: PilotTargets;
  readonly observed: {
    readonly totalAttempted: number;
    readonly totalSucceeded: number;
    readonly totalFailed: number;
    readonly successRatePct: number;
    readonly totalWallClockMs: number;
    readonly throughputLifecyclesPerSec: number;
    readonly latencyP50Ms: number;
    readonly latencyP95Ms: number;
    readonly latencyP99Ms: number;
    readonly latencyMaxMs: number;
    readonly doubleBookingsObserved: number;
    readonly duplicateClosuresObserved: number;
  };
  readonly gates: {
    readonly successRatePassed: boolean;
    readonly latencyP95Passed: boolean;
    readonly zeroDoubleBookingsPassed: boolean;
    readonly zeroDuplicateClosuresPassed: boolean;
    readonly allPassed: boolean;
  };
  readonly failures: readonly string[];
}

function pct(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[idx] ?? 0) * 100) / 100;
}

/**
 * Executes N concurrent full synthetic maintenance lifecycles (intake -> offer -> accept ->
 * tenant confirm -> contractor completion evidence -> tenant verify -> atomic non-financial closure)
 * against real PostgreSQL 19 and records strictly observed pass/fail & latency metrics.
 */
export async function runSyntheticConcurrencyBenchmark(
  concurrency = MEASURABLE_PILOT_TARGETS.lifecycleConcurrency
): Promise<ObservedBenchmarkResult> {
  const executor = createPgliteExecutor(new PGlite());
  const a = SYNTHETIC_SEED_IDS.orgAlpha;
  const targets: PilotTargets = { ...MEASURABLE_PILOT_TARGETS, lifecycleConcurrency: concurrency };

  try {
    await applyMigrations(executor, { targetEnv: 'local' });
    await seedDualOrganizationFixtures(executor);

    const tenant = await resolveActorMembership(executor, a.tenant2UserId, a.id);
    const manager = await resolveActorMembership(executor, a.managerUserId, a.id);
    if (!tenant || !manager) {
      throw new Error('Failed to resolve synthetic seed actors for benchmark.');
    }

    // Provision N distinct verified contractor availability slots (1 per concurrent lifecycle)
    const slotIds: string[] = [];
    const baseMs = Date.now() + 7 * 86_400_000;
    for (let i = 0; i < concurrency; i += 1) {
      const startsAt = new Date(baseMs + i * 3_600_000 * 3).toISOString();
      const endsAt = new Date(baseMs + i * 3_600_000 * 3 + 3_600_000 * 2).toISOString();
      const res = await executor.query<{ id: string }>(
        `INSERT INTO public.contractor_availability (organization_id, contractor_id, starts_at, ends_at, status)
         VALUES ($1::uuid, $2::uuid, $3::timestamptz, $4::timestamptz, 'available')
         RETURNING id`,
        [a.id, a.contractor1Id, startsAt, endsAt]
      );
      slotIds.push(res.rows[0]!.id);
    }

    const latencies: number[] = [];
    const failures: string[] = [];
    const wallStart = performance.now();

    const runOne = async (index: number) => {
      const t0 = performance.now();
      const tag = `bench-${index}`;
      const lang = index % 2 === 0 ? 'de' : 'en';
      const intake = await submitStructuredIntake(executor, tenant, {
        channel: 'web_text',
        language: lang,
        title: `Synthetic benchmark case #${index}`,
        symptoms:
          lang === 'de'
            ? `Tropfender Wasserhahn im Bad (Fall ${index})`
            : `Dripping bathroom faucet handle (case ${index})`,
        onsetDescription: lang === 'de' ? 'Seit heute Morgen' : 'Since this morning',
        locationInUnit: lang === 'de' ? 'Badezimmer' : 'Bathroom',
        accessPreferences: '09:00-17:00',
        duplicateAction: 'create_new',
        idempotencyKey: `bench:intake:${tag}`
      });
      if (!intake.ok || !intake.complaintId) {
        throw new Error(`Intake failed for ${tag}: ${intake.userMessage}`);
      }

      const offer = await createWorkOrderAndSendOffer(executor, {
        organizationId: a.id,
        complaintId: intake.complaintId,
        trade: 'plumbing',
        scopeSummary: `Benchmark repair #${index}`,
        contractorId: a.contractor1Id,
        availabilitySlotId: slotIds[index]!,
        offerRound: 1,
        expiresAtIso: new Date(Date.now() + 86_400_000).toISOString(),
        workOrderIdempotencyKey: `bench:wo:${tag}`,
        offerIdempotencyKey: `bench:offer:${tag}`,
        correlationId: `corr-${tag}`
      });

      const accepted = await respondToWorkOrderOffer(executor, {
        organizationId: a.id,
        offerId: offer.offerId,
        actorUserId: a.contractor1UserId,
        actorType: 'contractor',
        decision: 'accept',
        expectedWorkOrderVersion: offer.workOrderVersion,
        idempotencyKey: `bench:accept:${tag}`
      });

      await manageAppointment(executor, {
        organizationId: a.id,
        appointmentId: accepted.appointmentId!,
        actorUserId: a.tenant2UserId,
        actorType: 'tenant',
        action: 'confirm',
        expectedAppointmentVersion: 1,
        idempotencyKey: `bench:confirm:${tag}`
      });

      const woVer = await executor.query<{ version: number }>(
        'SELECT version FROM public.work_orders WHERE id = $1::uuid',
        [offer.workOrderId]
      );
      await advanceWorkOrderExecution(executor, {
        organizationId: a.id,
        workOrderId: offer.workOrderId,
        actorUserId: a.contractor1UserId,
        actorType: 'contractor',
        action: 'submit_completion',
        expectedWorkOrderVersion: Number(woVer.rows[0]!.version),
        summary: `Completed benchmark fixture repair #${index}.`,
        idempotencyKey: `bench:complete:${tag}`
      });

      const cmpVer1 = await executor.query<{ version: number }>(
        'SELECT version FROM public.complaints WHERE id = $1::uuid',
        [intake.complaintId]
      );
      await submitTenantVerificationOrFeedback(executor, tenant, {
        complaintId: intake.complaintId,
        action: 'verify_resolution',
        expectedVersion: Number(cmpVer1.rows[0]!.version),
        rating: 5,
        comment: `Verified #${index}`
      });

      const cmpVer2 = await executor.query<{ version: number }>(
        'SELECT version FROM public.complaints WHERE id = $1::uuid',
        [intake.complaintId]
      );
      const closed = await closeVerifiedComplaint(executor, manager, {
        complaintId: intake.complaintId,
        expectedVersion: Number(cmpVer2.rows[0]!.version),
        summaryNote: `Benchmark closure summary #${index}.`,
        idempotencyKey: `bench:close:${tag}`
      });
      if (closed.complaintStatus !== 'closed') {
        throw new Error(`Expected closed status for ${tag}, got ${closed.complaintStatus}`);
      }

      latencies.push(performance.now() - t0);
    };

    const settled = await Promise.allSettled(
      Array.from({ length: concurrency }, (_, i) => runOne(i))
    );
    const totalWallClockMs = Math.round((performance.now() - wallStart) * 100) / 100;

    for (let i = 0; i < settled.length; i += 1) {
      const r = settled[i]!;
      if (r.status === 'rejected') {
        failures.push(`case#${i}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      }
    }

    // Verify invariants directly against committed Postgres rows
    const doubleBookRes = await executor.query<{ dupes: number }>(
      `SELECT count(*)::integer AS dupes FROM (
         SELECT contractor_id, starts_at, ends_at
         FROM public.appointments
         WHERE organization_id = $1::uuid AND status IN ('proposed', 'confirmed', 'completed')
         GROUP BY contractor_id, starts_at, ends_at
         HAVING count(*) > 1
       ) t`,
      [a.id]
    );
    const dupCloseRes = await executor.query<{ dupes: number }>(
      `SELECT count(*)::integer AS dupes FROM (
         SELECT complaint_id
         FROM public.case_closure_summaries
         WHERE organization_id = $1::uuid AND superseded_at IS NULL
         GROUP BY complaint_id
         HAVING count(*) > 1
       ) t`,
      [a.id]
    );

    const sorted = [...latencies].sort((x, y) => x - y);
    const totalSucceeded = concurrency - failures.length;
    const successRatePct = Math.round((totalSucceeded / Math.max(1, concurrency)) * 1000) / 10;
    const doubleBookingsObserved = Number(doubleBookRes.rows[0]?.dupes ?? 0);
    const duplicateClosuresObserved = Number(dupCloseRes.rows[0]?.dupes ?? 0);
    const latencyP95Ms = pct(sorted, 95);

    const gates = {
      successRatePassed: successRatePct >= targets.minSuccessRatePct,
      latencyP95Passed: latencyP95Ms <= targets.maxLifecycleP95Ms,
      zeroDoubleBookingsPassed: doubleBookingsObserved <= targets.maxDoubleBookings,
      zeroDuplicateClosuresPassed: duplicateClosuresObserved <= targets.maxDuplicateClosures,
      allPassed: false
    };
    gates.allPassed =
      gates.successRatePassed &&
      gates.latencyP95Passed &&
      gates.zeroDoubleBookingsPassed &&
      gates.zeroDuplicateClosuresPassed;

    return {
      measuredAt: new Date().toISOString(),
      environment: 'local_pglite_pg19_synthetic',
      targets,
      observed: {
        totalAttempted: concurrency,
        totalSucceeded,
        totalFailed: failures.length,
        successRatePct,
        totalWallClockMs,
        throughputLifecyclesPerSec:
          totalWallClockMs > 0 ? Math.round((totalSucceeded / (totalWallClockMs / 1000)) * 100) / 100 : 0,
        latencyP50Ms: pct(sorted, 50),
        latencyP95Ms,
        latencyP99Ms: pct(sorted, 99),
        latencyMaxMs: sorted.length > 0 ? Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100 : 0,
        doubleBookingsObserved,
        duplicateClosuresObserved
      },
      gates,
      failures
    };
  } finally {
    await executor.close();
  }
}
