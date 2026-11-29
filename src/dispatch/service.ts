import { createHash, randomBytes } from 'node:crypto';
import type {
  ActorMembership,
  ActorType,
  AppointmentStatus,
  ComplaintStatus,
  PostgresExecutor,
  QueryResultRow,
  TradeType,
  WorkOrderOfferStatus,
  WorkOrderStatus
} from '../db/types.ts';

const ALLOWED_EVIDENCE_MIMES = new Map<string, string>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['application/pdf', 'pdf']
]);

const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;

export interface CreateOfferResult {
  readonly workOrderId: string;
  readonly offerId: string;
  readonly workOrderStatus: WorkOrderStatus;
  readonly workOrderVersion: number;
  readonly offerStatus: WorkOrderOfferStatus;
  readonly notificationId: string;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

export async function createWorkOrderAndSendOffer(
  executor: PostgresExecutor,
  params: {
    readonly organizationId: string;
    readonly complaintId: string;
    readonly trade: TradeType;
    readonly scopeSummary: string;
    readonly accessInstructions?: string | null;
    readonly preauthorizedLimitCents?: number;
    readonly contractorId: string;
    readonly availabilitySlotId: string;
    readonly offerRound: number;
    readonly expiresAtIso: string;
    readonly workflowRunId?: string | null;
    readonly workOrderIdempotencyKey: string;
    readonly offerIdempotencyKey: string;
    readonly correlationId: string;
    readonly actorUserId?: string | null;
    readonly actorType?: ActorType;
    readonly allowedNotificationChannels?: readonly string[];
    readonly externalReference?: string | null;
  }
): Promise<CreateOfferResult> {
  // Default strictly to in_app; extra channels only if explicitly configured and allowed
  const channels = (params.allowedNotificationChannels ?? ['in_app']).filter((ch) =>
    ['in_app', 'web_push', 'fcm', 'email'].includes(ch)
  );
  if (channels.length === 0) channels.push('in_app');

  const queryFn = async (tx: { query: PostgresExecutor['query'] }) => {
    const res = await tx.query<{
      work_order_id: string;
      offer_id: string;
      work_order_status: WorkOrderStatus;
      work_order_version: number;
      offer_status: WorkOrderOfferStatus;
      notification_id: string;
      outbox_event_id: string;
      deduplicated: boolean;
    }>(
      `SELECT *
       FROM public.create_work_order_and_offer_atomic(
         $1::uuid, $2::uuid, $3::text, $4::text, $5::text, $6::integer,
         $7::uuid, $8::uuid, $9::integer, $10::timestamptz, $11::text,
         $12::text, $13::text, $14::text, $15::uuid, $16::text, $17::text[], $18::text
       )`,
      [
        params.organizationId,
        params.complaintId,
        params.trade,
        params.scopeSummary,
        params.accessInstructions ?? null,
        Math.max(0, Math.trunc(params.preauthorizedLimitCents ?? 0)),
        params.contractorId,
        params.availabilitySlotId,
        params.offerRound,
        params.expiresAtIso,
        params.workflowRunId ?? null,
        params.workOrderIdempotencyKey,
        params.offerIdempotencyKey,
        params.correlationId,
        params.actorUserId ?? null,
        params.actorType ?? 'workflow',
        channels,
        params.externalReference ?? null
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('create_work_order_and_offer_atomic returned no row.');
    return {
      workOrderId: row.work_order_id,
      offerId: row.offer_id,
      workOrderStatus: row.work_order_status,
      workOrderVersion: Number(row.work_order_version),
      offerStatus: row.offer_status,
      notificationId: row.notification_id,
      outboxEventId: row.outbox_event_id,
      deduplicated: Boolean(row.deduplicated)
    };
  };

  return params.actorUserId
    ? executor.asActor(params.actorUserId, queryFn)
    : queryFn(executor);
}

export interface OfferResponseResult {
  readonly offerId: string;
  readonly workOrderId: string;
  readonly offerStatus: WorkOrderOfferStatus;
  readonly workOrderStatus: WorkOrderStatus;
  readonly workOrderVersion: number;
  readonly appointmentId: string | null;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

export async function respondToWorkOrderOffer(
  executor: PostgresExecutor,
  params: {
    readonly organizationId: string;
    readonly offerId: string;
    readonly actorUserId: string | null;
    readonly actorType: ActorType;
    readonly decision: 'accept' | 'decline' | 'expire';
    readonly expectedWorkOrderVersion: number;
    readonly availabilitySlotId?: string | null;
    readonly declineReason?: string | null;
    readonly idempotencyKey?: string | null;
    readonly correlationId?: string;
    readonly externalReference?: string | null;
  }
): Promise<OfferResponseResult> {
  const run = async (tx: { query: PostgresExecutor['query'] }) => {
    const res = await tx.query<{
      offer_id: string;
      work_order_id: string;
      offer_status: WorkOrderOfferStatus;
      work_order_status: WorkOrderStatus;
      work_order_version: number;
      appointment_id: string | null;
      outbox_event_id: string;
      deduplicated: boolean;
    }>(
      `SELECT *
       FROM public.respond_to_work_order_offer_atomic(
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::integer,
         $7::uuid, $8::text, $9::text, $10::text, $11::text
       )`,
      [
        params.organizationId,
        params.offerId,
        params.actorUserId,
        params.actorType,
        params.decision,
        params.expectedWorkOrderVersion,
        params.availabilitySlotId ?? null,
        params.declineReason ?? null,
        params.idempotencyKey ?? null,
        params.correlationId ?? `corr-${randomBytes(5).toString('hex')}`,
        params.externalReference ?? null
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('respond_to_work_order_offer_atomic returned no row.');
    return {
      offerId: row.offer_id,
      workOrderId: row.work_order_id,
      offerStatus: row.offer_status,
      workOrderStatus: row.work_order_status,
      workOrderVersion: Number(row.work_order_version),
      appointmentId: row.appointment_id,
      outboxEventId: row.outbox_event_id,
      deduplicated: Boolean(row.deduplicated)
    };
  };

  return params.actorUserId ? executor.asActor(params.actorUserId, run) : run(executor);
}

export interface ManageAppointmentResult {
  readonly appointmentId: string;
  readonly newAppointmentId: string | null;
  readonly appointmentStatus: AppointmentStatus;
  readonly appointmentVersion: number;
  readonly workOrderStatus: WorkOrderStatus;
  readonly complaintStatus: ComplaintStatus;
  readonly escalationApprovalId: string | null;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

export async function manageAppointment(
  executor: PostgresExecutor,
  params: {
    readonly organizationId: string;
    readonly appointmentId: string;
    readonly actorUserId: string | null;
    readonly actorType: ActorType;
    readonly action: 'confirm' | 'reschedule' | 'cancel' | 'no_show';
    readonly expectedAppointmentVersion: number;
    readonly newAvailabilitySlotId?: string | null;
    readonly reason?: string | null;
    readonly idempotencyKey?: string | null;
    readonly correlationId?: string;
    readonly externalReference?: string | null;
  }
): Promise<ManageAppointmentResult> {
  const run = async (tx: { query: PostgresExecutor['query'] }) => {
    const res = await tx.query<{
      appointment_id: string;
      new_appointment_id: string | null;
      appointment_status: AppointmentStatus;
      appointment_version: number;
      work_order_status: WorkOrderStatus;
      complaint_status: ComplaintStatus;
      escalation_approval_id: string | null;
      outbox_event_id: string;
      deduplicated: boolean;
    }>(
      `SELECT *
       FROM public.manage_appointment_atomic(
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::integer,
         $7::uuid, $8::text, $9::text, $10::text, $11::text
       )`,
      [
        params.organizationId,
        params.appointmentId,
        params.actorUserId,
        params.actorType,
        params.action,
        params.expectedAppointmentVersion,
        params.newAvailabilitySlotId ?? null,
        params.reason ?? null,
        params.idempotencyKey ?? null,
        params.correlationId ?? `corr-${randomBytes(5).toString('hex')}`,
        params.externalReference ?? null
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('manage_appointment_atomic returned no row.');
    return {
      appointmentId: row.appointment_id,
      newAppointmentId: row.new_appointment_id,
      appointmentStatus: row.appointment_status,
      appointmentVersion: Number(row.appointment_version),
      workOrderStatus: row.work_order_status,
      complaintStatus: row.complaint_status,
      escalationApprovalId: row.escalation_approval_id,
      outboxEventId: row.outbox_event_id,
      deduplicated: Boolean(row.deduplicated)
    };
  };

  return params.actorUserId ? executor.asActor(params.actorUserId, run) : run(executor);
}

export interface AdvanceExecutionResult {
  readonly workOrderId: string;
  readonly workOrderStatus: WorkOrderStatus;
  readonly workOrderVersion: number;
  readonly complaintStatus: ComplaintStatus;
  readonly attachmentId: string | null;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

export async function advanceWorkOrderExecution(
  executor: PostgresExecutor,
  params: {
    readonly organizationId: string;
    readonly workOrderId: string;
    readonly actorUserId: string;
    readonly actorType: ActorType;
    readonly action: 'start_work' | 'submit_completion' | 'mark_resolved';
    readonly expectedWorkOrderVersion: number;
    readonly summary?: string | null;
    readonly evidenceFile?: { readonly mimeType: string; readonly dataBase64: string } | null;
    readonly idempotencyKey?: string | null;
    readonly correlationId?: string;
  }
): Promise<AdvanceExecutionResult> {
  let evidencePath: string | null = null;
  let evidenceMime: string | null = null;
  let evidenceSize: number | null = null;
  let evidenceHash: string | null = null;

  if (params.evidenceFile) {
    const ext = ALLOWED_EVIDENCE_MIMES.get(params.evidenceFile.mimeType.trim().toLowerCase());
    if (!ext) {
      throw new Error('Invalid completion evidence file type. Allowed: JPEG, PNG, WebP, or PDF.');
    }
    const buf = Buffer.from(params.evidenceFile.dataBase64, 'base64');
    if (buf.length === 0 || buf.length > MAX_EVIDENCE_BYTES) {
      throw new Error('Completion evidence file must be non-empty and at most 5 MB.');
    }
    evidenceMime = params.evidenceFile.mimeType.trim().toLowerCase();
    evidenceSize = buf.length;
    evidenceHash = createHash('sha256').update(buf).digest('hex');
    evidencePath = `${params.organizationId}/work-orders/${params.workOrderId}/completion-${evidenceHash.slice(0, 16)}.${ext}`;
  }

  return executor.asActor(params.actorUserId, async (tx) => {
    const res = await tx.query<{
      work_order_id: string;
      work_order_status: WorkOrderStatus;
      work_order_version: number;
      complaint_status: ComplaintStatus;
      attachment_id: string | null;
      outbox_event_id: string;
      deduplicated: boolean;
    }>(
      `SELECT *
       FROM public.advance_work_order_execution_atomic(
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::text, $6::integer,
         $7::text, $8::text, $9::text, $10::integer, $11::text, $12::text, $13::text
       )`,
      [
        params.organizationId,
        params.workOrderId,
        params.actorUserId,
        params.actorType,
        params.action,
        params.expectedWorkOrderVersion,
        params.summary ?? null,
        evidencePath,
        evidenceMime,
        evidenceSize,
        evidenceHash,
        params.idempotencyKey ?? null,
        params.correlationId ?? `corr-${randomBytes(5).toString('hex')}`
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('advance_work_order_execution_atomic returned no row.');
    return {
      workOrderId: row.work_order_id,
      workOrderStatus: row.work_order_status,
      workOrderVersion: Number(row.work_order_version),
      complaintStatus: row.complaint_status,
      attachmentId: row.attachment_id,
      outboxEventId: row.outbox_event_id,
      deduplicated: Boolean(row.deduplicated)
    };
  });
}

export async function escalateDispatchException(
  executor: PostgresExecutor,
  params: {
    readonly organizationId: string;
    readonly complaintId: string;
    readonly workOrderId?: string | null;
    readonly workflowRunId?: string | null;
    readonly approvalType: 'spend_threshold' | 'emergency_override' | 'vendor_override' | 'manual_escalation';
    readonly reason: string;
    readonly eventName?: string;
    readonly attempts?: number;
    readonly idempotencyKey: string;
    readonly correlationId: string;
    readonly recordDeadLetter?: boolean;
  }
): Promise<{
  readonly approvalId: string;
  readonly deadLetterId: string | null;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}> {
  const res = await executor.query<{
    approval_id: string;
    dead_letter_id: string | null;
    outbox_event_id: string;
    deduplicated: boolean;
  }>(
    `SELECT *
     FROM public.escalate_dispatch_exception_atomic(
       $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text,
       $7::text, $8::integer, $9::text, $10::text, $11::boolean
     )`,
    [
      params.organizationId,
      params.complaintId,
      params.workOrderId ?? null,
      params.workflowRunId ?? null,
      params.approvalType,
      params.reason,
      params.eventName ?? 'complaint.ready_for_dispatch',
      params.attempts ?? 1,
      params.idempotencyKey,
      params.correlationId,
      Boolean(params.recordDeadLetter)
    ]
  );
  const row = res.rows[0];
  if (!row) throw new Error('escalate_dispatch_exception_atomic returned no row.');
  return {
    approvalId: row.approval_id,
    deadLetterId: row.dead_letter_id,
    outboxEventId: row.outbox_event_id,
    deduplicated: Boolean(row.deduplicated)
  };
}

export interface ContractorWorkOrderViewRow extends QueryResultRow {
  readonly organization_id: string;
  readonly work_order_id: string;
  readonly complaint_id: string;
  readonly reference_code: string;
  readonly complaint_title: string;
  readonly urgency: string;
  readonly language: string;
  readonly trade: TradeType;
  readonly work_order_status: WorkOrderStatus;
  readonly scope_summary: string;
  readonly assigned_contractor_id: string | null;
  readonly preauthorized_limit_cents: number;
  readonly work_order_version: number;
  readonly property_name: string;
  readonly postal_code: string;
  readonly city: string;
  readonly unit_code: string;
  readonly visible_access_instructions: string | null;
  readonly access_instructions_visible: boolean;
  readonly completion_summary: string | null;
  readonly completed_at: string | null;
}

export async function listContractorJobInbox(
  executor: PostgresExecutor,
  contractorUserId: string
): Promise<{
  readonly workOrders: readonly ContractorWorkOrderViewRow[];
  readonly pendingOffers: readonly QueryResultRow[];
}> {
  return executor.asActor(contractorUserId, async (tx) => {
    const [woRes, offerRes] = await Promise.all([
      tx.query<ContractorWorkOrderViewRow>(
        'SELECT * FROM public.v_contractor_work_orders ORDER BY updated_at DESC'
      ),
      tx.query(
        `SELECT woo.id AS offer_id, woo.work_order_id, woo.complaint_id, woo.contractor_id,
                woo.availability_slot_id, woo.offer_round, woo.status, woo.expires_at,
                wo.version AS work_order_version, wo.trade, wo.scope_summary
         FROM public.work_order_offers woo
         JOIN public.work_orders wo
           ON wo.organization_id = woo.organization_id AND wo.id = woo.work_order_id
         WHERE woo.status = 'offered'
         ORDER BY woo.created_at DESC`
      )
    ]);
    return { workOrders: woRes.rows, pendingOffers: offerRes.rows };
  });
}

export interface ManagerExceptionQueueRow extends QueryResultRow {
  readonly organization_id: string;
  readonly approval_id: string;
  readonly approval_type: string;
  readonly approval_status: string;
  readonly request_summary: string;
  readonly complaint_id: string | null;
  readonly reference_code: string | null;
  readonly complaint_status: string | null;
  readonly urgency: string | null;
  readonly work_order_id: string | null;
  readonly work_order_status: string | null;
  readonly dead_letter_id: string | null;
  readonly dead_letter_status: string | null;
  readonly dead_letter_error: string | null;
  readonly dead_letter_attempts: number | null;
  readonly created_at: string;
}

export async function listManagerExceptionQueue(
  executor: PostgresExecutor,
  managerUserId: string
): Promise<readonly ManagerExceptionQueueRow[]> {
  return executor.asActor(managerUserId, async (tx) => {
    const res = await tx.query<ManagerExceptionQueueRow>(
      'SELECT * FROM public.v_manager_exception_queue ORDER BY created_at DESC'
    );
    return res.rows;
  });
}

export async function replayDeadLetterWorkflow(
  executor: PostgresExecutor,
  managerActor: ActorMembership,
  deadLetterId: string,
  correlationId = `corr-replay-${randomBytes(5).toString('hex')}`
): Promise<{ readonly replayed: boolean; readonly outboxEventId: string }> {
  if (managerActor.role !== 'manager' && managerActor.role !== 'owner') {
    throw new Error('Forbidden: manager role required to replay dead-letter workflows.');
  }

  return executor.transaction(async (tx) => {
    const dlRes = await tx.query<{
      id: string;
      organization_id: string;
      complaint_id: string | null;
      work_order_id: string | null;
      event_name: string;
      payload: Record<string, unknown>;
      status: string;
    }>(
      `SELECT id, organization_id, complaint_id, work_order_id, event_name, payload, status
       FROM public.workflow_dead_letters
       WHERE organization_id = $1::uuid AND id = $2::uuid
       FOR UPDATE`,
      [managerActor.organizationId, deadLetterId]
    );
    const dl = dlRes.rows[0];
    if (!dl) throw new Error('Dead-letter record not found in organization.');
    if (dl.status !== 'open') {
      throw new Error(`Dead-letter record ${deadLetterId} is already ${dl.status}.`);
    }

    const replayIdem = `replay:dl:${dl.id}:${Date.now()}`;
    const outboxRes = await tx.query<{ id: string }>(
      `INSERT INTO public.transactional_outbox (
         organization_id, event_name, aggregate_type, aggregate_id,
         idempotency_key, correlation_id, payload
       ) VALUES (
         $1::uuid, $2::text, 'complaint', $3::uuid, $4::text, $5::text, $6::jsonb
       )
       RETURNING id`,
      [
        managerActor.organizationId,
        dl.event_name || 'complaint.ready_for_dispatch',
        dl.complaint_id ?? dl.id,
        replayIdem,
        correlationId,
        JSON.stringify({
          ...dl.payload,
          organizationId: managerActor.organizationId,
          complaintId: dl.complaint_id,
          workOrderId: dl.work_order_id,
          replayedFromDeadLetterId: dl.id
        })
      ]
    );

    await tx.query(
      `UPDATE public.workflow_dead_letters
       SET status = 'replayed',
           replayed_by_user_id = $3::uuid,
           replayed_at = now(),
           updated_at = now()
       WHERE organization_id = $1::uuid AND id = $2::uuid`,
      [managerActor.organizationId, dl.id, managerActor.userId]
    );

    const outboxRow = outboxRes.rows[0];
    if (!outboxRow) throw new Error('Failed to enqueue replay outbox event.');

    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, idempotency_key, metadata
       ) VALUES (
         $1::uuid, $2::uuid, 'manager', 'workflow.dead_letter_replayed', 'workflow_dead_letter', $3::uuid,
         'succeeded', $4::text, $5::text, $6::jsonb
       )`,
      [
        managerActor.organizationId,
        managerActor.userId,
        dl.id,
        correlationId,
        `audit:${replayIdem}`,
        JSON.stringify({ outbox_event_id: outboxRow.id, event_name: dl.event_name })
      ]
    );

    return { replayed: true, outboxEventId: outboxRow.id };
  });
}
