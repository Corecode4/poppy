import type {
  ActorMembership,
  ActorType,
  AppointmentRow,
  AttachmentRow,
  ComplaintCategory,
  ComplaintRow,
  ComplaintStatus,
  ComplaintUrgency,
  DataSyncHealthRow,
  OutboxEventRow,
  PostgresExecutor,
  QueryResultRow,
  StatusEventRow,
  SupportedLanguage,
  WorkOrderRow
} from './types.ts';

const FORBIDDEN_REASONING_KEYS = new Set([
  'reasoning',
  'chain_of_thought',
  'thought',
  'thoughts',
  'hidden_reasoning',
  'private_reasoning',
  'password',
  'secret',
  'api_key'
]);

/**
 * Enforces the strict invariant that hidden model reasoning or secrets are NEVER persisted.
 */
export function assertNoForbiddenKeys(payload: Readonly<Record<string, unknown>>, label: string): void {
  const stack: unknown[] = [payload];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const [key, value] of Object.entries(current as Record<string, unknown>)) {
      if (FORBIDDEN_REASONING_KEYS.has(key.toLowerCase())) {
        throw new Error(`Forbidden key "${key}" rejected in ${label} (hidden reasoning and secrets must never be stored).`);
      }
      if (value && typeof value === 'object') stack.push(value);
    }
  }
}

export async function resolveActorMembership(
  executor: PostgresExecutor,
  actorUserId: string,
  organizationId: string
): Promise<ActorMembership | null> {
  return executor.asActor(actorUserId, async (tx) => {
    const res = await tx.query<{
      id: string;
      organization_id: string;
      user_id: string;
      role: ActorMembership['role'];
      status: ActorMembership['status'];
    }>(
      `SELECT id, organization_id, user_id, role, status
       FROM public.memberships
       WHERE organization_id = $1 AND user_id = $2 AND status = 'active'`,
      [organizationId, actorUserId]
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      membershipId: row.id,
      organizationId: row.organization_id,
      userId: row.user_id,
      role: row.role,
      status: row.status
    };
  });
}

export interface CreateComplaintInput {
  readonly organizationId: string;
  readonly actorUserId: string;
  readonly propertyId: string;
  readonly unitId: string;
  readonly tenancyId: string | null;
  readonly tenantUserId: string;
  readonly referenceCode: string;
  readonly channel: 'web_text' | 'in_app_voice' | 'android_app' | 'manager_console';
  readonly language: SupportedLanguage;
  readonly category: ComplaintCategory;
  readonly urgency: ComplaintUrgency;
  readonly title: string;
  readonly description: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly externalReference?: string | null;
}

export interface CreateComplaintResult {
  readonly complaintId: string;
  readonly status: ComplaintStatus;
  readonly version: number;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

export async function createComplaintAtomic(
  executor: PostgresExecutor,
  input: CreateComplaintInput
): Promise<CreateComplaintResult> {
  return executor.asActor(input.actorUserId, async (tx) => {
    const res = await tx.query<{
      complaint_id: string;
      status: ComplaintStatus;
      version: number;
      outbox_event_id: string;
      deduplicated: boolean;
    }>(
      `SELECT complaint_id, status, version, outbox_event_id, deduplicated
       FROM public.create_complaint_atomic(
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::uuid,
         $7::text, $8::text, $9::text, $10::text, $11::text, $12::text, $13::text,
         $14::text, $15::text, $16::text
       )`,
      [
        input.organizationId,
        input.actorUserId,
        input.propertyId,
        input.unitId,
        input.tenancyId,
        input.tenantUserId,
        input.referenceCode,
        input.channel,
        input.language,
        input.category,
        input.urgency,
        input.title,
        input.description,
        input.idempotencyKey,
        input.correlationId,
        input.externalReference ?? null
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('create_complaint_atomic returned no row.');
    return {
      complaintId: row.complaint_id,
      status: row.status,
      version: Number(row.version),
      outboxEventId: row.outbox_event_id,
      deduplicated: Boolean(row.deduplicated)
    };
  });
}

export interface TransitionComplaintInput {
  readonly organizationId: string;
  readonly complaintId: string;
  readonly actorUserId: string;
  readonly actorType: ActorType;
  readonly expectedVersion: number;
  readonly toStatus: ComplaintStatus;
  readonly reason: string;
  readonly idempotencyKey: string;
  readonly correlationId: string;
  readonly externalReference?: string | null;
}

export interface TransitionComplaintResult {
  readonly complaintId: string;
  readonly fromStatus: string | null;
  readonly toStatus: ComplaintStatus;
  readonly version: number;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

export async function transitionComplaintStatusAtomic(
  executor: PostgresExecutor,
  input: TransitionComplaintInput
): Promise<TransitionComplaintResult> {
  return executor.asActor(input.actorUserId, async (tx) => {
    const res = await tx.query<{
      complaint_id: string;
      from_status: string | null;
      to_status: ComplaintStatus;
      version: number;
      outbox_event_id: string;
      deduplicated: boolean;
    }>(
      `SELECT complaint_id, from_status, to_status, version, outbox_event_id, deduplicated
       FROM public.transition_complaint_status_atomic(
         $1::uuid, $2::uuid, $3::uuid, $4::text, $5::integer,
         $6::text, $7::text, $8::text, $9::text, $10::text
       )`,
      [
        input.organizationId,
        input.complaintId,
        input.actorUserId,
        input.actorType,
        input.expectedVersion,
        input.toStatus,
        input.reason,
        input.idempotencyKey,
        input.correlationId,
        input.externalReference ?? null
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('transition_complaint_status_atomic returned no row.');
    return {
      complaintId: row.complaint_id,
      fromStatus: row.from_status,
      toStatus: row.to_status,
      version: Number(row.version),
      outboxEventId: row.outbox_event_id,
      deduplicated: Boolean(row.deduplicated)
    };
  });
}

export async function listComplaintsForActor(
  executor: PostgresExecutor,
  actorUserId: string,
  organizationId?: string
): Promise<readonly ComplaintRow[]> {
  return executor.asActor(actorUserId, async (tx) => {
    const sql = organizationId
      ? 'SELECT * FROM public.complaints WHERE organization_id = $1 ORDER BY updated_at DESC'
      : 'SELECT * FROM public.complaints ORDER BY updated_at DESC';
    const res = await tx.query<ComplaintRow>(sql, organizationId ? [organizationId] : []);
    return res.rows;
  });
}

export interface CommittedCaseSnapshot {
  readonly complaint: ComplaintRow;
  readonly workOrders: readonly WorkOrderRow[];
  readonly appointments: readonly AppointmentRow[];
  readonly statusEvents: readonly StatusEventRow[];
  readonly attachments: readonly AttachmentRow[];
  readonly restoredAt: string;
  readonly committedVersion: number;
}

/**
 * Restores complete committed operational state after page refresh or realtime reconnect.
 * Executes strictly under RLS for the authenticated actor.
 */
export async function getCommittedCaseSnapshot(
  executor: PostgresExecutor,
  actorUserId: string,
  complaintId: string
): Promise<CommittedCaseSnapshot | null> {
  return executor.asActor(actorUserId, async (tx) => {
    const complaintRes = await tx.query<ComplaintRow>(
      'SELECT * FROM public.complaints WHERE id = $1',
      [complaintId]
    );
    const complaint = complaintRes.rows[0];
    if (!complaint) return null;

    const [woRes, apptRes, statusRes, attRes] = await Promise.all([
      tx.query<WorkOrderRow>(
        'SELECT * FROM public.work_orders WHERE organization_id = $1 AND complaint_id = $2 ORDER BY created_at ASC',
        [complaint.organization_id, complaint.id]
      ),
      tx.query<AppointmentRow>(
        'SELECT * FROM public.appointments WHERE organization_id = $1 AND complaint_id = $2 ORDER BY starts_at ASC',
        [complaint.organization_id, complaint.id]
      ),
      tx.query<StatusEventRow>(
        `SELECT * FROM public.status_events
         WHERE organization_id = $1 AND entity_type = 'complaint' AND entity_id = $2
         ORDER BY created_at ASC`,
        [complaint.organization_id, complaint.id]
      ),
      tx.query<AttachmentRow>(
        'SELECT * FROM public.attachments WHERE organization_id = $1 AND complaint_id = $2 ORDER BY created_at ASC',
        [complaint.organization_id, complaint.id]
      )
    ]);

    return {
      complaint,
      workOrders: woRes.rows,
      appointments: apptRes.rows,
      statusEvents: statusRes.rows,
      attachments: attRes.rows,
      restoredAt: new Date().toISOString(),
      committedVersion: Number(complaint.version)
    };
  });
}

export interface RecordToolCallInput {
  readonly organizationId: string;
  readonly agentRunId: string;
  readonly actorUserId: string | null;
  readonly toolName: string;
  readonly actionIntent: Record<string, unknown>;
  readonly policyDecision: 'allow' | 'deny' | 'escalate';
  readonly policyReasonCode: string;
  readonly executionStatus: 'pending' | 'succeeded' | 'denied' | 'failed';
  readonly resultSummary: Record<string, unknown>;
  readonly correlationId: string;
  readonly idempotencyKey: string;
  readonly externalReference?: string | null;
}

export async function recordToolCallAtomic(
  executor: PostgresExecutor,
  input: RecordToolCallInput
): Promise<{ readonly toolCallId: string; readonly deduplicated: boolean }> {
  assertNoForbiddenKeys(input.actionIntent, 'actionIntent');
  assertNoForbiddenKeys(input.resultSummary, 'resultSummary');

  const res = await executor.query<{ tool_call_id: string; deduplicated: boolean }>(
    `SELECT tool_call_id, deduplicated
     FROM public.record_tool_call_atomic(
       $1::uuid, $2::uuid, $3::uuid, $4::text, $5::jsonb, $6::text,
       $7::text, $8::text, $9::jsonb, $10::text, $11::text, $12::text
     )`,
    [
      input.organizationId,
      input.agentRunId,
      input.actorUserId,
      input.toolName,
      JSON.stringify(input.actionIntent),
      input.policyDecision,
      input.policyReasonCode,
      input.executionStatus,
      JSON.stringify(input.resultSummary),
      input.correlationId,
      input.idempotencyKey,
      input.externalReference ?? null
    ]
  );
  const row = res.rows[0];
  if (!row) throw new Error('record_tool_call_atomic returned no row.');
  return {
    toolCallId: row.tool_call_id,
    deduplicated: Boolean(row.deduplicated)
  };
}

export interface OutboxReconciliationReport {
  readonly claimedCount: number;
  readonly publishedCount: number;
  readonly failedCount: number;
  readonly deadLetteredCount: number;
  readonly processedEventIds: readonly string[];
}

export async function reconcileOutboxBatch(
  executor: PostgresExecutor,
  workerId: string,
  publish: (event: OutboxEventRow) => Promise<{ readonly externalReference?: string }>,
  options: { readonly limit?: number; readonly staleLockSeconds?: number; readonly backoffSeconds?: number } = {}
): Promise<OutboxReconciliationReport> {
  const claimedRes = await executor.query<OutboxEventRow>(
    'SELECT * FROM public.claim_outbox_events($1::text, $2::integer, $3::integer)',
    [workerId, options.limit ?? 20, options.staleLockSeconds ?? 120]
  );

  let publishedCount = 0;
  let failedCount = 0;
  let deadLetteredCount = 0;
  const processedEventIds: string[] = [];

  for (const event of claimedRes.rows) {
    processedEventIds.push(event.id);
    try {
      const delivery = await publish(event);
      await executor.query('SELECT public.mark_outbox_published($1::uuid, $2::text)', [
        event.id,
        delivery.externalReference ?? null
      ]);
      publishedCount += 1;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const res = await executor.query<{ fail_outbox_event: string }>(
        'SELECT public.fail_outbox_event($1::uuid, $2::text, $3::integer)',
        [event.id, message, options.backoffSeconds ?? 60]
      );
      failedCount += 1;
      if (res.rows[0]?.fail_outbox_event === 'dead_letter') {
        deadLetteredCount += 1;
      }
    }
  }

  return {
    claimedCount: claimedRes.rows.length,
    publishedCount,
    failedCount,
    deadLetteredCount,
    processedEventIds
  };
}

export async function getDataSyncHealthForActor(
  executor: PostgresExecutor,
  actorUserId: string
): Promise<{
  readonly healthy: boolean;
  readonly organizations: readonly DataSyncHealthRow[];
  readonly alerts: readonly { readonly organizationSlug: string; readonly reason: string }[];
}> {
  const rows = await executor.asActor(actorUserId, async (tx) => {
    const res = await tx.query<DataSyncHealthRow>(
      'SELECT * FROM public.v_data_sync_health ORDER BY organization_slug ASC'
    );
    return res.rows;
  });

  const alerts: { organizationSlug: string; reason: string }[] = [];
  for (const row of rows) {
    if (Number(row.dead_letter_count) > 0) {
      alerts.push({
        organizationSlug: row.organization_slug,
        reason: `${row.dead_letter_count} dead-letter outbox event(s) require manager replay.`
      });
    }
    if (Number(row.stale_event_count) > 0) {
      alerts.push({
        organizationSlug: row.organization_slug,
        reason: `${row.stale_event_count} stale unsynced outbox event(s) older than 120s (oldest ${row.oldest_unsynced_age_seconds}s).`
      });
    }
  }

  return {
    healthy: alerts.length === 0,
    organizations: rows,
    alerts
  };
}

export async function replayOrganizationOutbox(
  executor: PostgresExecutor,
  actorUserId: string,
  organizationId: string,
  correlationId: string
): Promise<number> {
  return executor.asActor(actorUserId, async (tx) => {
    const res = await tx.query<{ replay_outbox_events: number }>(
      'SELECT public.replay_outbox_events($1::uuid, $2::uuid, $3::text, true, 120)',
      [organizationId, actorUserId, correlationId]
    );
    return Number(res.rows[0]?.replay_outbox_events ?? 0);
  });
}

export interface RetentionPurgeResult extends QueryResultRow {
  readonly redacted_messages: number;
  readonly redacted_call_transcripts: number;
  readonly cleared_call_audio: number;
}

export async function purgeExpiredEphemeralMedia(
  executor: PostgresExecutor
): Promise<{
  readonly redactedMessages: number;
  readonly redactedCallTranscripts: number;
  readonly clearedCallAudio: number;
}> {
  const res = await executor.query<RetentionPurgeResult>(
    'SELECT redacted_messages, redacted_call_transcripts, cleared_call_audio FROM public.purge_expired_ephemeral_media()'
  );
  const row = res.rows[0];
  return {
    redactedMessages: Number(row?.redacted_messages ?? 0),
    redactedCallTranscripts: Number(row?.redacted_call_transcripts ?? 0),
    clearedCallAudio: Number(row?.cleared_call_audio ?? 0)
  };
}
