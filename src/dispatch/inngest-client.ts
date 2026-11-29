import { Inngest, eventType } from 'inngest';
import { z } from 'zod';
import type { PlatformConfig } from '../config/env.ts';

export const INNGEST_EVENT_NAMES = {
  complaintReadyForDispatch: 'poppy/complaint.ready_for_dispatch',
  dispatchOfferResponded: 'poppy/dispatch.offer_responded',
  appointmentTenantResponded: 'poppy/appointment.tenant_responded',
  appointmentCancelled: 'poppy/appointment.cancelled',
  appointmentNoShow: 'poppy/appointment.no_show',
  workOrderAwaitingVerification: 'poppy/work_order.awaiting_verification',
  outboxReconcileRequested: 'poppy/outbox.reconcile_requested',
  deadLetterReplay: 'poppy/workflow.dead_letter_replay'
} as const;

export const OUTBOX_TO_INNGEST_EVENT: Readonly<Record<string, string>> = {
  'complaint.ready_for_dispatch': INNGEST_EVENT_NAMES.complaintReadyForDispatch,
  'dispatch.offer_responded': INNGEST_EVENT_NAMES.dispatchOfferResponded,
  'appointment.tenant_responded': INNGEST_EVENT_NAMES.appointmentTenantResponded,
  'appointment.cancelled': INNGEST_EVENT_NAMES.appointmentCancelled,
  'appointment.no_show': INNGEST_EVENT_NAMES.appointmentNoShow,
  'work_order.awaiting_verification': INNGEST_EVENT_NAMES.workOrderAwaitingVerification,
  'workflow.dead_letter_replay': INNGEST_EVENT_NAMES.deadLetterReplay
};

export const complaintReadyForDispatchEvent = eventType(
  INNGEST_EVENT_NAMES.complaintReadyForDispatch,
  {
    schema: z.object({
      organizationId: z.string().uuid(),
      complaintId: z.string().uuid(),
      suggestedTrade: z.enum([
        'plumbing',
        'heating_hvac',
        'electrical',
        'locks_security',
        'appliances',
        'general_maintenance'
      ]).optional(),
      requestedPreauthorizedCents: z.number().int().min(0).optional(),
      idempotencyKey: z.string().min(4),
      correlationId: z.string().min(4),
      offerTimeout: z.string().optional(),
      tenantTimeout: z.string().optional(),
      maxOfferAttempts: z.number().int().min(1).max(10).optional()
    })
  }
);

export const dispatchOfferRespondedEvent = eventType(INNGEST_EVENT_NAMES.dispatchOfferResponded, {
  schema: z.object({
    organizationId: z.string().uuid(),
    complaintId: z.string().uuid(),
    workOrderId: z.string().uuid(),
    offerId: z.string().uuid(),
    contractorId: z.string().uuid(),
    decision: z.enum(['accepted', 'declined', 'expired']),
    appointmentId: z.string().uuid().optional().nullable(),
    availabilitySlotId: z.string().uuid().optional().nullable(),
    workflowRunId: z.string().optional().nullable()
  })
});

export const appointmentTenantRespondedEvent = eventType(
  INNGEST_EVENT_NAMES.appointmentTenantResponded,
  {
    schema: z.object({
      organizationId: z.string().uuid(),
      complaintId: z.string().uuid(),
      workOrderId: z.string().uuid(),
      appointmentId: z.string().uuid(),
      newAppointmentId: z.string().uuid().optional().nullable(),
      action: z.enum(['confirmed', 'rescheduled', 'cancelled', 'no_show']),
      workflowRunId: z.string().optional().nullable()
    })
  }
);

export const outboxReconcileRequestedEvent = eventType(
  INNGEST_EVENT_NAMES.outboxReconcileRequested,
  {
    schema: z.object({
      organizationId: z.string().uuid().optional(),
      workerId: z.string().min(2).optional(),
      limit: z.number().int().min(1).max(100).optional()
    })
  }
);

export const deadLetterReplayEvent = eventType(INNGEST_EVENT_NAMES.deadLetterReplay, {
  schema: z.object({
    organizationId: z.string().uuid(),
    deadLetterId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    correlationId: z.string().min(4)
  })
});

export function createPoppyInngestClient(
  config: PlatformConfig,
  rawEnv: Readonly<Record<string, string | undefined>> = process.env
) {
  const eventKey = String(rawEnv.INNGEST_EVENT_KEY || '').trim() || undefined;
  const signingKey = String(rawEnv.INNGEST_SIGNING_KEY || '').trim() || undefined;
  const signingKeyFallback = String(rawEnv.INNGEST_SIGNING_KEY_FALLBACK || '').trim() || undefined;
  const isDev = config.appEnv === 'local' && !signingKey && !eventKey;

  const client = new Inngest({
    id: config.inngest.appId,
    eventKey,
    signingKey,
    signingKeyFallback,
    env: rawEnv.INNGEST_ENV || config.appEnv,
    baseUrl: config.inngest.baseUrl ?? undefined,
    isDev
  });

  return {
    client,
    signingKey,
    signingKeyFallback,
    isDev
  };
}
