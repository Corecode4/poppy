import { randomBytes } from 'node:crypto';
import { NonRetriableError, RetryAfterError, cron } from 'inngest';
import type { PlatformFoundation } from '../adapters/registry.ts';
import type { PostgresExecutor, TradeType, WorkflowRunRow } from '../db/types.ts';
import { selectEligibleContractorsForComplaint } from './contractor-selector.ts';
import {
  INNGEST_EVENT_NAMES,
  complaintReadyForDispatchEvent,
  deadLetterReplayEvent,
  outboxReconcileRequestedEvent,
  type createPoppyInngestClient
} from './inngest-client.ts';
import {
  createWorkOrderAndSendOffer,
  escalateDispatchException,
  respondToWorkOrderOffer
} from './service.ts';

export interface DurableStepDriver {
  run<T>(id: string, fn: () => Promise<T>): Promise<T>;
  waitForEvent<T = Record<string, unknown>>(
    id: string,
    opts: {
      readonly event: string;
      readonly timeout: string;
      readonly if?: string;
    }
  ): Promise<{ readonly name: string; readonly data: T } | null>;
}

export interface DispatchWorkflowInput {
  readonly organizationId: string;
  readonly complaintId: string;
  readonly suggestedTrade?: TradeType;
  readonly requestedPreauthorizedCents?: number;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly externalRunId: string;
  readonly offerTimeout?: string;
  readonly tenantTimeout?: string;
  readonly maxOfferAttempts?: number;
  readonly now?: () => Date;
}

export interface DispatchWorkflowOutcome {
  readonly outcome: 'scheduled' | 'escalated' | 'deduplicated';
  readonly workflowRunId: string;
  readonly workOrderId: string | null;
  readonly offerId: string | null;
  readonly appointmentId: string | null;
  readonly contractorId: string | null;
  readonly approvalId: string | null;
  readonly reasonCode: string;
}

interface PersistedDispatchCheckpoint {
  workOrderId?: string | null;
  workOrderVersion?: number;
  activeOfferId?: string | null;
  activeContractorId?: string | null;
  activeSlotId?: string | null;
  activeOfferRound?: number;
  activeOfferExpiresAt?: string | null;
  appointmentId?: string | null;
  attemptedContractorIds?: string[];
  rescheduleCount?: number;
  finalOutcome?: DispatchWorkflowOutcome;
}

function parseDurationToMs(duration: string, fallbackMs: number): number {
  const match = /^(\d+)\s*(ms|s|m|h|d)$/i.exec(duration.trim());
  if (!match || !match[1] || !match[2]) return fallbackMs;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === 'ms') return amount;
  if (unit === 's') return amount * 1_000;
  if (unit === 'm') return amount * 60_000;
  if (unit === 'h') return amount * 3_600_000;
  return amount * 86_400_000;
}

function mapCategoryToTrade(category: string): TradeType {
  switch (category) {
    case 'water_leak':
      return 'plumbing';
    case 'heating':
      return 'heating_hvac';
    case 'electrical':
      return 'electrical';
    case 'locks':
      return 'locks_security';
    case 'appliances':
      return 'appliances';
    default:
      return 'general_maintenance';
  }
}

async function persistWorkflowCheckpoint(
  executor: PostgresExecutor,
  params: {
    readonly organizationId: string;
    readonly workflowRunId: string;
    readonly status: WorkflowRunRow['status'];
    readonly currentStep: string;
    readonly workOrderId?: string | null;
    readonly deadlineAt?: string | null;
    readonly checkpointState: PersistedDispatchCheckpoint;
    readonly lastError?: string | null;
    readonly completed?: boolean;
  }
): Promise<void> {
  await executor.query(
    `UPDATE public.workflow_runs
     SET status = $3::text,
         current_step = $4::text,
         work_order_id = COALESCE($5::uuid, work_order_id),
         deadline_at = $6::timestamptz,
         checkpoint_state = $7::jsonb,
         last_error = $8::text,
         completed_at = CASE WHEN $9::boolean THEN now() ELSE completed_at END,
         version = version + 1,
         updated_at = now()
     WHERE organization_id = $1::uuid AND id = $2::uuid`,
    [
      params.organizationId,
      params.workflowRunId,
      params.status,
      params.currentStep,
      params.workOrderId ?? null,
      params.deadlineAt ?? null,
      JSON.stringify(params.checkpointState),
      params.lastError ?? null,
      Boolean(params.completed)
    ]
  );
}

/**
 * Core durable contractor dispatch workflow shared identically between:
 *  - Official Inngest v4 `inngest.createFunction(...)` runtime
 *  - Restart-recovery engine & deterministic durable execution tests
 */
export async function executeContractorDispatchWorkflow(
  deps: {
    readonly executor: PostgresExecutor;
    readonly foundation: PlatformFoundation;
  },
  input: DispatchWorkflowInput,
  step: DurableStepDriver
): Promise<DispatchWorkflowOutcome> {
  const nowFn = input.now ?? (() => new Date());
  const offerTimeout = input.offerTimeout ?? '30m';
  const tenantTimeout = input.tenantTimeout ?? '4h';
  const maxOfferAttempts = Math.min(Math.max(input.maxOfferAttempts ?? 3, 1), 10);
  const requestedPreauth = Math.max(0, Math.trunc(input.requestedPreauthorizedCents ?? 0));

  // 1. Initialize or resume durable workflow_runs record idempotently
  const initState = await step.run('init-workflow-run', async () => {
    const wfIdem = `wf:dispatch:${input.idempotencyKey}`;
    const existingRes = await deps.executor.query<WorkflowRunRow>(
      `SELECT * FROM public.workflow_runs
       WHERE organization_id = $1::uuid AND idempotency_key = $2::text`,
      [input.organizationId, wfIdem]
    );
    const existing = existingRes.rows[0];
    if (existing) {
      return {
        workflowRunId: existing.id,
        status: existing.status,
        checkpoint: (existing.checkpoint_state ?? {}) as PersistedDispatchCheckpoint
      };
    }

    const insertedRes = await deps.executor.query<{ id: string }>(
      `INSERT INTO public.workflow_runs (
         organization_id, workflow_name, aggregate_type, aggregate_id, complaint_id,
         status, current_step, external_run_id, checkpoint_state,
         correlation_id, idempotency_key
       ) VALUES (
         $1::uuid, 'poppy-contractor-dispatch-workflow', 'complaint', $2::uuid, $2::uuid,
         'running', 'init-workflow-run', $3::text, '{}'::jsonb,
         $4::text, $5::text
       )
       RETURNING id`,
      [
        input.organizationId,
        input.complaintId,
        input.externalRunId,
        input.correlationId,
        wfIdem
      ]
    );
    const insertedRow = insertedRes.rows[0];
    if (!insertedRow) {
      throw new Error('Failed to create durable workflow_runs record.');
    }
    return {
      workflowRunId: insertedRow.id,
      status: 'running' as WorkflowRunRow['status'],
      checkpoint: {} as PersistedDispatchCheckpoint
    };
  });

  if (
    (initState.status === 'completed' || initState.status === 'escalated') &&
    initState.checkpoint.finalOutcome
  ) {
    return {
      ...initState.checkpoint.finalOutcome,
      outcome: 'deduplicated'
    };
  }

  const checkpoint: PersistedDispatchCheckpoint = {
    attemptedContractorIds: [...(initState.checkpoint.attemptedContractorIds ?? [])],
    ...initState.checkpoint
  };

  // 2. Policy & kill-switch preflight
  const preflight = await step.run('policy-and-complaint-preflight', async () => {
    const decision = deps.foundation.evaluateAutonomy({
      action: 'dispatch_preauthorized_work_order',
      requiresDispatch: true,
      usage: { estimatedSpendCents: requestedPreauth }
    });

    if (!decision.allowed) {
      if (
        decision.reasonCode === 'KILL_SWITCH_DISPATCH' ||
        decision.reasonCode === 'KILL_SWITCH_AUTONOMY'
      ) {
        throw new RetryAfterError(decision.reason, '2m');
      }
      return {
        allowed: false as const,
        reasonCode: decision.reasonCode,
        explanation: decision.reason
      };
    }

    const cmpRes = await deps.executor.query<{
      id: string;
      status: string;
      category: string;
      urgency: string;
      title: string;
      description: string;
      access_preferences: string | null;
      unit_access_notes: string | null;
      suggested_trade: TradeType | null;
      facts_sufficient: boolean | null;
    }>(
      `SELECT c.id, c.status, c.category, c.urgency, c.title, c.description,
              c.access_preferences, u.access_notes AS unit_access_notes,
              pd.suggested_trade, pd.facts_sufficient_for_dispatch AS facts_sufficient
       FROM public.complaints c
       JOIN public.units u ON u.organization_id = c.organization_id AND u.id = c.unit_id
       LEFT JOIN LATERAL (
         SELECT suggested_trade, facts_sufficient_for_dispatch
         FROM public.policy_decisions
         WHERE organization_id = c.organization_id AND complaint_id = c.id
         ORDER BY created_at DESC LIMIT 1
       ) pd ON true
       WHERE c.organization_id = $1::uuid AND c.id = $2::uuid`,
      [input.organizationId, input.complaintId]
    );

    const cmp = cmpRes.rows[0];
    if (!cmp) {
      throw new NonRetriableError(
        `Complaint ${input.complaintId} not found in organization ${input.organizationId}.`
      );
    }
    if (cmp.urgency === 'emergency' || cmp.category === 'emergency_hazard') {
      return {
        allowed: false as const,
        reasonCode: 'EMERGENCY_REQUIRES_ESCALATION',
        explanation: 'Emergency complaints bypass routine autonomous contractor dispatch.'
      };
    }
    if (cmp.status === 'intake' && cmp.facts_sufficient === false) {
      return {
        allowed: false as const,
        reasonCode: 'INCOMPLETE_INTAKE_FACTS',
        explanation: 'Required intake facts are incomplete; dispatch blocked until facts are provided.'
      };
    }

    const trade: TradeType =
      input.suggestedTrade ?? cmp.suggested_trade ?? mapCategoryToTrade(cmp.category);
    const accessParts = [cmp.unit_access_notes, cmp.access_preferences].filter(Boolean);
    return {
      allowed: true as const,
      trade,
      scopeSummary: `${cmp.title}: ${cmp.description}`.slice(0, 1800),
      accessInstructions: accessParts.length > 0 ? accessParts.join(' | ').slice(0, 900) : null
    };
  });

  if (!preflight.allowed) {
    const esc = await step.run('escalate-policy-block', async () => {
      const approvalType =
        preflight.reasonCode === 'BUDGET_PREAUTH_SPEND_EXCEEDED'
          ? 'spend_threshold'
          : preflight.reasonCode === 'EMERGENCY_REQUIRES_ESCALATION'
            ? 'emergency_override'
            : 'manual_escalation';
      const res = await escalateDispatchException(deps.executor, {
        organizationId: input.organizationId,
        complaintId: input.complaintId,
        workOrderId: checkpoint.workOrderId ?? null,
        workflowRunId: initState.workflowRunId,
        approvalType,
        reason: preflight.explanation,
        idempotencyKey: `esc:preflight:${input.idempotencyKey}`,
        correlationId: input.correlationId
      });
      const finalOutcome: DispatchWorkflowOutcome = {
        outcome: 'escalated',
        workflowRunId: initState.workflowRunId,
        workOrderId: checkpoint.workOrderId ?? null,
        offerId: null,
        appointmentId: null,
        contractorId: null,
        approvalId: res.approvalId,
        reasonCode: preflight.reasonCode
      };
      await persistWorkflowCheckpoint(deps.executor, {
        organizationId: input.organizationId,
        workflowRunId: initState.workflowRunId,
        status: 'escalated',
        currentStep: 'escalate-policy-block',
        checkpointState: { ...checkpoint, finalOutcome },
        lastError: preflight.explanation,
        completed: true
      });
      return finalOutcome;
    });
    return esc;
  }

  // 3. Offer loop with durable waits & restart-safe checkpoint resumption
  const startRound = Math.max(1, checkpoint.activeOfferRound ?? 1);
  for (let round = startRound; round <= maxOfferAttempts; round += 1) {
    // 3a. Either reuse an already-sent active offer (restart recovery!) or select next eligible contractor & send offer
    const offerStep = await step.run(`offer-round-${round}-send`, async () => {
      // Check if this round already has a persisted offer (crash/restart safety!)
      if (checkpoint.activeOfferId && checkpoint.activeOfferRound === round && checkpoint.workOrderId) {
        const existingOfferRes = await deps.executor.query<{
          id: string;
          status: string;
          contractor_id: string;
          availability_slot_id: string | null;
          expires_at: string;
          wo_version: number;
          appt_id: string | null;
          appt_status: string | null;
        }>(
          `SELECT woo.id, woo.status, woo.contractor_id, woo.availability_slot_id, woo.expires_at,
                  wo.version AS wo_version,
                  (SELECT a.id FROM public.appointments a
                   WHERE a.organization_id = woo.organization_id AND a.work_order_id = woo.work_order_id
                   ORDER BY a.created_at DESC LIMIT 1) AS appt_id,
                  (SELECT a.status FROM public.appointments a
                   WHERE a.organization_id = woo.organization_id AND a.work_order_id = woo.work_order_id
                   ORDER BY a.created_at DESC LIMIT 1) AS appt_status
           FROM public.work_order_offers woo
           JOIN public.work_orders wo
             ON wo.organization_id = woo.organization_id AND wo.id = woo.work_order_id
           WHERE woo.organization_id = $1::uuid AND woo.id = $2::uuid`,
          [input.organizationId, checkpoint.activeOfferId]
        );
        const existingOffer = existingOfferRes.rows[0];
        if (existingOffer) {
          return {
            selected: true as const,
            resumed: true,
            workOrderId: checkpoint.workOrderId,
            workOrderVersion: Number(existingOffer.wo_version),
            offerId: existingOffer.id,
            offerStatus: existingOffer.status,
            contractorId: existingOffer.contractor_id,
            slotId: existingOffer.availability_slot_id,
            expiresAtIso: new Date(existingOffer.expires_at).toISOString(),
            existingAppointmentId: existingOffer.appt_id,
            existingAppointmentStatus: existingOffer.appt_status
          };
        }
      }

      const selection = await selectEligibleContractorsForComplaint(deps.executor, {
        organizationId: input.organizationId,
        complaintId: input.complaintId,
        trade: preflight.trade,
        requestedPreauthorizedCents: requestedPreauth,
        excludeContractorIds: checkpoint.attemptedContractorIds ?? [],
        now: nowFn()
      });

      if (selection.budgetExceeded) {
        return {
          selected: false as const,
          reasonCode: 'BUDGET_PREAUTH_SPEND_EXCEEDED',
          approvalType: 'spend_threshold' as const,
          explanation: `Requested preauthorized amount (${requestedPreauth}c) exceeds org policy cap (${selection.policyMaxPreauthorizedCents}c).`
        };
      }

      const candidate = selection.candidates[0];
      if (!candidate) {
        const rejectionSummary = selection.rejected
          .map((r) => `${r.companyName}:${r.reasonCode}`)
          .slice(0, 5)
          .join(', ');
        return {
          selected: false as const,
          reasonCode: round === 1 ? 'NO_ELIGIBLE_CONTRACTORS' : 'ALL_CONTRACTORS_EXHAUSTED',
          approvalType: 'vendor_override' as const,
          explanation: `No approved contractor with verified availability available for trade "${preflight.trade}" (${rejectionSummary || 'none registered'}). No appointment fabricated.`
        };
      }

      const expiresAtIso = new Date(
        nowFn().getTime() + parseDurationToMs(offerTimeout, 30 * 60_000)
      ).toISOString();

      const sent = await createWorkOrderAndSendOffer(deps.executor, {
        organizationId: input.organizationId,
        complaintId: input.complaintId,
        trade: preflight.trade,
        scopeSummary: preflight.scopeSummary,
        accessInstructions: preflight.accessInstructions,
        preauthorizedLimitCents: requestedPreauth,
        contractorId: candidate.contractorId,
        availabilitySlotId: candidate.nextVerifiedSlot.slotId,
        offerRound: round,
        expiresAtIso,
        workflowRunId: input.externalRunId,
        workOrderIdempotencyKey: `wo:dispatch:${input.complaintId}`,
        offerIdempotencyKey: `offer:${input.complaintId}:r${round}:${candidate.contractorId}`,
        correlationId: input.correlationId,
        actorType: 'workflow',
        allowedNotificationChannels: ['in_app'],
        externalReference: input.externalRunId
      });

      checkpoint.workOrderId = sent.workOrderId;
      checkpoint.workOrderVersion = sent.workOrderVersion;
      checkpoint.activeOfferId = sent.offerId;
      checkpoint.activeContractorId = candidate.contractorId;
      checkpoint.activeSlotId = candidate.nextVerifiedSlot.slotId;
      checkpoint.activeOfferRound = round;
      checkpoint.activeOfferExpiresAt = expiresAtIso;

      await persistWorkflowCheckpoint(deps.executor, {
        organizationId: input.organizationId,
        workflowRunId: initState.workflowRunId,
        status: 'waiting',
        currentStep: `wait-offer-round-${round}`,
        workOrderId: sent.workOrderId,
        deadlineAt: expiresAtIso,
        checkpointState: checkpoint
      });

      return {
        selected: true as const,
        resumed: false,
        workOrderId: sent.workOrderId,
        workOrderVersion: sent.workOrderVersion,
        offerId: sent.offerId,
        offerStatus: sent.offerStatus as string,
        contractorId: candidate.contractorId,
        slotId: candidate.nextVerifiedSlot.slotId,
        expiresAtIso,
        existingAppointmentId: null as string | null,
        existingAppointmentStatus: null as string | null
      };
    });

    if (!offerStep.selected) {
      return step.run(`escalate-no-contractor-r${round}`, async () => {
        const esc = await escalateDispatchException(deps.executor, {
          organizationId: input.organizationId,
          complaintId: input.complaintId,
          workOrderId: checkpoint.workOrderId ?? null,
          workflowRunId: initState.workflowRunId,
          approvalType: offerStep.approvalType,
          reason: offerStep.explanation,
          idempotencyKey: `esc:nocontractor:${input.idempotencyKey}:r${round}`,
          correlationId: input.correlationId
        });
        const finalOutcome: DispatchWorkflowOutcome = {
          outcome: 'escalated',
          workflowRunId: initState.workflowRunId,
          workOrderId: checkpoint.workOrderId ?? null,
          offerId: checkpoint.activeOfferId ?? null,
          appointmentId: null,
          contractorId: null,
          approvalId: esc.approvalId,
          reasonCode: offerStep.reasonCode
        };
        await persistWorkflowCheckpoint(deps.executor, {
          organizationId: input.organizationId,
          workflowRunId: initState.workflowRunId,
          status: 'escalated',
          currentStep: `escalate-no-contractor-r${round}`,
          workOrderId: checkpoint.workOrderId ?? null,
          checkpointState: { ...checkpoint, finalOutcome },
          lastError: offerStep.explanation,
          completed: true
        });
        return finalOutcome;
      });
    }

    // 3b. Durable wait for contractor response (or pick up already-recorded response after restart)
    let decision: 'accepted' | 'declined' | 'expired';
    let appointmentId: string | null = offerStep.existingAppointmentId;

    if (offerStep.offerStatus === 'accepted') {
      decision = 'accepted';
    } else if (offerStep.offerStatus === 'declined') {
      decision = 'declined';
    } else if (offerStep.offerStatus === 'expired') {
      decision = 'expired';
    } else {
      const contractorEvent = await step.waitForEvent<{
        offerId: string;
        decision: 'accepted' | 'declined' | 'expired';
        appointmentId?: string | null;
      }>(`wait-offer-round-${round}`, {
        event: INNGEST_EVENT_NAMES.dispatchOfferResponded,
        timeout: offerTimeout,
        if: `async.data.offerId == "${offerStep.offerId}"`
      });

      if (!contractorEvent) {
        // Forced or real timeout: check live DB in case contractor responded just before timer elapsed
        const resolvedTimeout = await step.run(`expire-offer-round-${round}`, async () => {
          const checkRes = await deps.executor.query<{
            status: string;
            wo_version: number;
            appt_id: string | null;
          }>(
            `SELECT woo.status, wo.version AS wo_version,
                    (SELECT a.id FROM public.appointments a
                     WHERE a.organization_id = woo.organization_id AND a.work_order_id = woo.work_order_id
                     ORDER BY a.created_at DESC LIMIT 1) AS appt_id
             FROM public.work_order_offers woo
             JOIN public.work_orders wo
               ON wo.organization_id = woo.organization_id AND wo.id = woo.work_order_id
             WHERE woo.organization_id = $1::uuid AND woo.id = $2::uuid`,
            [input.organizationId, offerStep.offerId]
          );
          const current = checkRes.rows[0];
          if (current?.status === 'accepted') {
            return { decision: 'accepted' as const, appointmentId: current.appt_id };
          }
          if (current?.status === 'declined') {
            return { decision: 'declined' as const, appointmentId: null };
          }
          if (current?.status === 'offered') {
            await respondToWorkOrderOffer(deps.executor, {
              organizationId: input.organizationId,
              offerId: offerStep.offerId,
              actorUserId: null,
              actorType: 'workflow',
              decision: 'expire',
              expectedWorkOrderVersion: Number(current.wo_version),
              declineReason: `Offer timed out after ${offerTimeout}`,
              idempotencyKey: `expire:${offerStep.offerId}`,
              correlationId: input.correlationId,
              externalReference: input.externalRunId
            });
          }
          return { decision: 'expired' as const, appointmentId: null };
        });
        decision = resolvedTimeout.decision;
        appointmentId = resolvedTimeout.appointmentId;
      } else {
        decision = contractorEvent.data.decision;
        appointmentId = contractorEvent.data.appointmentId ?? null;
      }
    }

    if (decision !== 'accepted') {
      // Advance checkpoint past this contractor and try next eligible contractor
      await step.run(`record-offer-miss-r${round}`, async () => {
        const tried = new Set(checkpoint.attemptedContractorIds ?? []);
        tried.add(offerStep.contractorId);
        checkpoint.attemptedContractorIds = [...tried];
        checkpoint.activeOfferId = null;
        checkpoint.activeContractorId = null;
        checkpoint.activeOfferRound = round + 1;
        await persistWorkflowCheckpoint(deps.executor, {
          organizationId: input.organizationId,
          workflowRunId: initState.workflowRunId,
          status: 'running',
          currentStep: `record-offer-miss-r${round}`,
          workOrderId: offerStep.workOrderId,
          checkpointState: checkpoint
        });
      });
      continue;
    }

    // 3c. Contractor accepted -> durable wait for tenant agreement (NEVER fabricate confirmation!)
    const resolvedApptId =
      appointmentId ??
      (await step.run(`lookup-proposed-appointment-r${round}`, async () => {
        const res = await deps.executor.query<{ id: string }>(
          `SELECT id FROM public.appointments
           WHERE organization_id = $1::uuid AND work_order_id = $2::uuid
           ORDER BY created_at DESC LIMIT 1`,
          [input.organizationId, offerStep.workOrderId]
        );
        return res.rows[0]?.id ?? null;
      }));

    if (!resolvedApptId) {
      throw new NonRetriableError(
        `Offer ${offerStep.offerId} was accepted without a persisted appointment proposal.`
      );
    }

    let currentApptId = resolvedApptId;
    for (let confirmRound = 1; confirmRound <= 3; confirmRound += 1) {
      const tenantDeadlineIso = new Date(
        nowFn().getTime() + parseDurationToMs(tenantTimeout, 4 * 3_600_000)
      ).toISOString();

      const apptStatusCheck = await step.run(
        `checkpoint-tenant-wait-r${round}-c${confirmRound}`,
        async () => {
          checkpoint.appointmentId = currentApptId;
          checkpoint.rescheduleCount = confirmRound - 1;
          await persistWorkflowCheckpoint(deps.executor, {
            organizationId: input.organizationId,
            workflowRunId: initState.workflowRunId,
            status: 'waiting',
            currentStep: `wait-tenant-confirm-r${round}-c${confirmRound}`,
            workOrderId: offerStep.workOrderId,
            deadlineAt: tenantDeadlineIso,
            checkpointState: checkpoint
          });
          const res = await deps.executor.query<{ status: string }>(
            `SELECT status FROM public.appointments
             WHERE organization_id = $1::uuid AND id = $2::uuid`,
            [input.organizationId, currentApptId]
          );
          return res.rows[0]?.status ?? 'proposed';
        }
      );

      let tenantAction: 'confirmed' | 'rescheduled' | 'cancelled' | 'no_show' | 'timeout';
      let nextApptId: string | null = null;

      if (apptStatusCheck === 'confirmed') {
        tenantAction = 'confirmed';
      } else {
        const tenantEvent = await step.waitForEvent<{
          appointmentId: string;
          newAppointmentId?: string | null;
          action: 'confirmed' | 'rescheduled' | 'cancelled' | 'no_show';
        }>(`wait-tenant-confirm-r${round}-c${confirmRound}`, {
          event: INNGEST_EVENT_NAMES.appointmentTenantResponded,
          timeout: tenantTimeout,
          if: `async.data.appointmentId == "${currentApptId}"`
        });

        if (!tenantEvent) {
          // Verify DB state before declaring timeout (handles crash/restart races)
          const liveCheck = await step.run(`verify-tenant-timeout-r${round}-c${confirmRound}`, async () => {
            const res = await deps.executor.query<{ status: string }>(
              `SELECT status FROM public.appointments
               WHERE organization_id = $1::uuid AND id = $2::uuid`,
              [input.organizationId, currentApptId]
            );
            return res.rows[0]?.status ?? 'proposed';
          });
          tenantAction = liveCheck === 'confirmed' ? 'confirmed' : 'timeout';
        } else {
          tenantAction = tenantEvent.data.action;
          nextApptId = tenantEvent.data.newAppointmentId ?? null;
        }
      }

      if (tenantAction === 'confirmed') {
        return step.run(`finalize-scheduled-r${round}`, async () => {
          const finalOutcome: DispatchWorkflowOutcome = {
            outcome: 'scheduled',
            workflowRunId: initState.workflowRunId,
            workOrderId: offerStep.workOrderId,
            offerId: offerStep.offerId,
            appointmentId: currentApptId,
            contractorId: offerStep.contractorId,
            approvalId: null,
            reasonCode: 'APPOINTMENT_CONFIRMED'
          };
          await persistWorkflowCheckpoint(deps.executor, {
            organizationId: input.organizationId,
            workflowRunId: initState.workflowRunId,
            status: 'completed',
            currentStep: `finalize-scheduled-r${round}`,
            workOrderId: offerStep.workOrderId,
            checkpointState: { ...checkpoint, finalOutcome },
            completed: true
          });
          return finalOutcome;
        });
      }

      if (tenantAction === 'rescheduled' && nextApptId && confirmRound < 3) {
        currentApptId = nextApptId;
        continue;
      }

      // Timeout, cancellation, no-show, or exceeded reschedules -> escalate cleanly without fabricating confirmation
      return step.run(`escalate-appointment-stall-r${round}-c${confirmRound}`, async () => {
        const reason =
          tenantAction === 'timeout'
            ? `Tenant appointment confirmation timed out after ${tenantTimeout}; appointment not fabricated.`
            : `Appointment did not reach confirmed status (outcome=${tenantAction}); escalated to manager exception queue.`;
        const esc = await escalateDispatchException(deps.executor, {
          organizationId: input.organizationId,
          complaintId: input.complaintId,
          workOrderId: offerStep.workOrderId,
          workflowRunId: initState.workflowRunId,
          approvalType: 'manual_escalation',
          reason,
          idempotencyKey: `esc:tenant:${input.idempotencyKey}:${currentApptId}`,
          correlationId: input.correlationId
        });
        const finalOutcome: DispatchWorkflowOutcome = {
          outcome: 'escalated',
          workflowRunId: initState.workflowRunId,
          workOrderId: offerStep.workOrderId,
          offerId: offerStep.offerId,
          appointmentId: currentApptId,
          contractorId: offerStep.contractorId,
          approvalId: esc.approvalId,
          reasonCode:
            tenantAction === 'timeout' ? 'TENANT_CONFIRMATION_TIMEOUT' : 'APPOINTMENT_ESCALATED'
        };
        await persistWorkflowCheckpoint(deps.executor, {
          organizationId: input.organizationId,
          workflowRunId: initState.workflowRunId,
          status: 'escalated',
          currentStep: `escalate-appointment-stall-r${round}-c${confirmRound}`,
          workOrderId: offerStep.workOrderId,
          checkpointState: { ...checkpoint, finalOutcome },
          lastError: reason,
          completed: true
        });
        return finalOutcome;
      });
    }
  }

  // 4. All maxOfferAttempts exhausted without contractor acceptance -> escalate to Manager Exception Queue
  return step.run('escalate-retries-exhausted', async () => {
    const reason = `No contractor accepted after ${maxOfferAttempts} offer round(s). Escalated to manager exception queue; no confirmed appointment fabricated.`;
    const esc = await escalateDispatchException(deps.executor, {
      organizationId: input.organizationId,
      complaintId: input.complaintId,
      workOrderId: checkpoint.workOrderId ?? null,
      workflowRunId: initState.workflowRunId,
      approvalType: 'manual_escalation',
      reason,
      idempotencyKey: `esc:exhausted:${input.idempotencyKey}`,
      correlationId: input.correlationId
    });
    const finalOutcome: DispatchWorkflowOutcome = {
      outcome: 'escalated',
      workflowRunId: initState.workflowRunId,
      workOrderId: checkpoint.workOrderId ?? null,
      offerId: checkpoint.activeOfferId ?? null,
      appointmentId: null,
      contractorId: null,
      approvalId: esc.approvalId,
      reasonCode: 'CONTRACTOR_RETRIES_EXHAUSTED'
    };
    await persistWorkflowCheckpoint(deps.executor, {
      organizationId: input.organizationId,
      workflowRunId: initState.workflowRunId,
      status: 'escalated',
      currentStep: 'escalate-retries-exhausted',
      workOrderId: checkpoint.workOrderId ?? null,
      checkpointState: { ...checkpoint, finalOutcome },
      lastError: reason,
      completed: true
    });
    return finalOutcome;
  });
}

/**
 * Registers the official Inngest v4 functions bound to Poppy's runtime Postgres executor and foundation.
 */
export function createPoppyInngestFunctions(deps: {
  readonly inngestClient: ReturnType<typeof createPoppyInngestClient>['client'];
  readonly foundation: PlatformFoundation;
  readonly getExecutor: () => Promise<{ readonly executor: PostgresExecutor; readonly release: () => Promise<void> } | null>;
  readonly reconcileOutbox: (executor: PostgresExecutor, workerId: string, limit?: number) => Promise<unknown>;
}) {
  const contractorDispatchFn = deps.inngestClient.createFunction(
    {
      id: 'poppy-contractor-dispatch-workflow',
      name: 'Poppy Contractor Dispatch & Scheduling Workflow',
      triggers: [complaintReadyForDispatchEvent],
      idempotency: 'event.data.idempotencyKey',
      concurrency: [
        { scope: 'fn', key: 'event.data.organizationId', limit: 4 },
        { scope: 'fn', key: 'event.data.complaintId', limit: 1 }
      ],
      retries: 4,
      onFailure: async ({ error, event, step }) => {
        await step.run('dead-letter-to-manager-queue', async () => {
          const handle = await deps.getExecutor();
          if (!handle) return { recorded: false, reason: 'DATABASE_URL not configured' };
          try {
            const orig = (event.data.event?.data ?? {}) as {
              organizationId?: string;
              complaintId?: string;
              idempotencyKey?: string;
              correlationId?: string;
            };
            if (!orig.organizationId || !orig.complaintId) {
              return { recorded: false, reason: 'Missing complaint identifiers in failed event' };
            }
            const errMsg = error instanceof Error ? error.message : String(error);
            const esc = await escalateDispatchException(handle.executor, {
              organizationId: orig.organizationId,
              complaintId: orig.complaintId,
              approvalType: 'manual_escalation',
              reason: `Durable dispatch workflow exhausted retries: ${errMsg}`,
              eventName: INNGEST_EVENT_NAMES.complaintReadyForDispatch,
              attempts: 5,
              idempotencyKey: `dl:${orig.idempotencyKey ?? event.data.run_id}`,
              correlationId: orig.correlationId ?? `corr-dl-${randomBytes(4).toString('hex')}`,
              recordDeadLetter: true
            });
            return { recorded: true, ...esc };
          } finally {
            await handle.release();
          }
        });
      }
    },
    async ({ event, step, runId }) => {
      const handle = await deps.getExecutor();
      if (!handle) {
        throw new RetryAfterError(
          'Postgres DATABASE_URL not configured for durable dispatch workflow.',
          '5m'
        );
      }
      try {
        const driver: DurableStepDriver = {
          run: (id, fn) => step.run(id, fn) as Promise<never>,
          waitForEvent: (id, opts) =>
            step.waitForEvent(id, {
              event: opts.event,
              timeout: opts.timeout,
              ...(opts.if ? { if: opts.if } : {})
            }) as Promise<never>
        };
        return await executeContractorDispatchWorkflow(
          { executor: handle.executor, foundation: deps.foundation },
          {
            organizationId: event.data.organizationId,
            complaintId: event.data.complaintId,
            suggestedTrade: event.data.suggestedTrade,
            requestedPreauthorizedCents: event.data.requestedPreauthorizedCents,
            idempotencyKey: event.data.idempotencyKey,
            correlationId: event.data.correlationId,
            externalRunId: `inngest:run:${runId}`,
            offerTimeout: event.data.offerTimeout,
            tenantTimeout: event.data.tenantTimeout,
            maxOfferAttempts: event.data.maxOfferAttempts
          },
          driver
        );
      } finally {
        await handle.release();
      }
    }
  );

  const outboxReconcilerFn = deps.inngestClient.createFunction(
    {
      id: 'poppy-outbox-reconciler',
      name: 'Poppy Transactional Outbox Reconciler',
      triggers: [cron('*/2 * * * *'), outboxReconcileRequestedEvent],
      concurrency: [{ scope: 'fn', limit: 1 }],
      retries: 3
    },
    async ({ step, runId }) => {
      return step.run('reconcile-committed-outbox-batch', async () => {
        const handle = await deps.getExecutor();
        if (!handle) {
          return { skipped: true, reason: 'DATABASE_URL not configured' };
        }
        try {
          return await deps.reconcileOutbox(handle.executor, `inngest-reconciler:${runId}`, 25);
        } finally {
          await handle.release();
        }
      });
    }
  );

  const deadLetterRecoveryFn = deps.inngestClient.createFunction(
    {
      id: 'poppy-dead-letter-recovery',
      name: 'Poppy Dead-Letter Workflow Recovery',
      triggers: [deadLetterReplayEvent],
      idempotency: 'event.data.deadLetterId',
      concurrency: [{ scope: 'fn', key: 'event.data.organizationId', limit: 2 }],
      retries: 2
    },
    async ({ event, step }) => {
      return step.run('trigger-outbox-reconcile-after-replay', async () => {
        const handle = await deps.getExecutor();
        if (!handle) return { skipped: true, reason: 'DATABASE_URL not configured' };
        try {
          return await deps.reconcileOutbox(
            handle.executor,
            `dead-letter-recovery:${event.data.deadLetterId}`,
            20
          );
        } finally {
          await handle.release();
        }
      });
    }
  );

  return [contractorDispatchFn, outboxReconcilerFn, deadLetterRecoveryFn] as const;
}
