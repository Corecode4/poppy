import { createHash, randomBytes } from 'node:crypto';
import type {
  ActorMembership,
  CaseFeedbackRow,
  ComplaintStatus,
  NotificationPreferenceRow,
  OrganizationInviteRow,
  PostgresExecutor,
  QueryResultRow,
  SupportedLanguage
} from '../db/types.ts';
import { transitionComplaintStatusAtomic } from '../db/queries.ts';
import { advanceWorkOrderExecution, listContractorJobInbox } from '../dispatch/service.ts';

const ALLOWED_EVIDENCE_MIMES = new Map<string, string>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['application/pdf', 'pdf']
]);
const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024;

export interface ResolvedPortalSession {
  readonly actor: ActorMembership;
  readonly profile: {
    readonly id: string;
    readonly email: string;
    readonly username: string;
    readonly fullName: string;
    readonly preferredLanguage: SupportedLanguage;
    readonly allowAiCalls: boolean;
    readonly isDemoAccount: boolean;
  };
  readonly organization: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly defaultLanguage: SupportedLanguage;
    readonly timezone: string;
    readonly autonomyEnabled: boolean;
    readonly isDemo: boolean;
  };
  readonly contractorId: string | null;
}

export async function resolvePortalSessionByEmail(
  executor: PostgresExecutor,
  sessionEmail: string,
  options: {
    readonly allowDemoFixtures: boolean;
    readonly authenticatedUserId?: string;
    readonly requestedOrgId?: string;
  }
): Promise<ResolvedPortalSession | null> {
  const email = sessionEmail.trim().toLowerCase();
  if (!email) return null;

  const res = await executor.query<{
    membership_id: string;
    organization_id: string;
    user_id: string;
    role: ActorMembership['role'];
    membership_status: ActorMembership['status'];
    email: string;
    username: string;
    full_name: string;
    preferred_language: SupportedLanguage;
    allow_ai_calls: boolean;
    is_demo_account: boolean;
    org_slug: string;
    org_name: string;
    org_default_language: SupportedLanguage;
    org_timezone: string;
    org_autonomy_enabled: boolean;
    org_is_demo: boolean;
    contractor_id: string | null;
  }>(
    `SELECT
       m.id AS membership_id,
       m.organization_id,
       m.user_id,
       m.role,
       m.status AS membership_status,
       p.email,
       p.username,
       p.full_name,
       p.preferred_language,
       p.allow_ai_calls,
       p.is_demo_account,
       o.slug AS org_slug,
       o.name AS org_name,
       o.default_language AS org_default_language,
       o.timezone AS org_timezone,
       o.autonomy_enabled AS org_autonomy_enabled,
       o.is_demo AS org_is_demo,
       (
         SELECT c.id FROM public.contractors c
         WHERE c.organization_id = m.organization_id AND c.user_id = m.user_id
         LIMIT 1
       ) AS contractor_id
     FROM public.profiles p
     JOIN public.memberships m ON m.user_id = p.id AND m.status = 'active'
     JOIN public.organizations o ON o.id = m.organization_id
     WHERE lower(p.email) = $1::text
       AND p.is_active = true
       AND ($2::uuid IS NULL OR m.organization_id = $2::uuid)
     ORDER BY m.created_at ASC
     LIMIT 1`,
    [email, options.requestedOrgId ?? null]
  );

  const row = res.rows[0];
  if (!row) return null;
  if (options.authenticatedUserId && !row.org_is_demo && options.authenticatedUserId !== row.user_id) return null;

  if (row.org_is_demo && !options.allowDemoFixtures) {
    throw Object.assign(
      new Error('Demo fixture organizations are disabled in this environment.'),
      { status: 403 }
    );
  }
  if (row.is_demo_account && !row.org_is_demo) {
    throw Object.assign(
      new Error('Isolation violation: demo account cannot access a customer organization.'),
      { status: 403 }
    );
  }

  return {
    actor: {
      membershipId: row.membership_id,
      organizationId: row.organization_id,
      userId: row.user_id,
      role: row.role,
      status: row.membership_status
    },
    profile: {
      id: row.user_id,
      email: row.email,
      username: row.username,
      fullName: row.full_name,
      preferredLanguage: row.preferred_language,
      allowAiCalls: Boolean(row.allow_ai_calls),
      isDemoAccount: Boolean(row.is_demo_account)
    },
    organization: {
      id: row.organization_id,
      slug: row.org_slug,
      name: row.org_name,
      defaultLanguage: row.org_default_language,
      timezone: row.org_timezone,
      autonomyEnabled: Boolean(row.org_autonomy_enabled),
      isDemo: Boolean(row.org_is_demo)
    },
    contractorId: row.contractor_id
  };
}

function assertManager(actor: ActorMembership): void {
  if (actor.role !== 'manager' && actor.role !== 'owner') {
    throw Object.assign(new Error('Forbidden: manager membership required.'), { status: 403 });
  }
}

function assertContractor(actor: ActorMembership): void {
  if (actor.role !== 'contractor') {
    throw Object.assign(new Error('Forbidden: contractor membership required.'), { status: 403 });
  }
}

export async function listPortalCases(
  executor: PostgresExecutor,
  actor: ActorMembership,
  filters: {
    readonly q?: string;
    readonly status?: string;
    readonly urgency?: string;
    readonly page?: number;
    readonly pageSize?: number;
  } = {}
): Promise<{
  readonly items: readonly QueryResultRow[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
  readonly totalPages: number;
}> {
  const page = Math.max(1, Math.trunc(filters.page ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.trunc(filters.pageSize ?? 10)));
  const offset = (page - 1) * pageSize;
  const search = filters.q?.trim() ? `%${filters.q.trim()}%` : null;
  const status = filters.status && filters.status !== 'all' ? filters.status.trim() : null;
  const urgency = filters.urgency && filters.urgency !== 'all' ? filters.urgency.trim() : null;

  return executor.asActor(actor.userId, async (tx) => {
    const countRes = await tx.query<{ cnt: number }>(
      `SELECT count(*)::integer AS cnt
       FROM public.complaints c
       JOIN public.properties p ON p.organization_id = c.organization_id AND p.id = c.property_id
       LEFT JOIN public.units u ON u.organization_id = c.organization_id AND u.id = c.unit_id
       WHERE c.organization_id = $1::uuid
         AND ($2::text IS NULL OR c.status = $2::text)
         AND ($3::text IS NULL OR c.urgency = $3::text)
         AND (
           $4::text IS NULL
           OR c.title ILIKE $4::text
           OR c.description ILIKE $4::text
           OR c.reference_code ILIKE $4::text
           OR p.property_code ILIKE $4::text
           OR COALESCE(u.unit_code, '') ILIKE $4::text
         )`,
      [actor.organizationId, status, urgency, search]
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);

    const itemsRes = await tx.query(
      `SELECT
         c.id,
         c.reference_code,
         c.title,
         c.description,
         c.category,
         c.urgency,
         c.status,
         c.language,
         c.onset_description,
         c.location_in_unit,
         c.access_preferences,
         c.autonomy_override,
         c.sla_due_at,
         c.version,
         c.created_at,
         c.updated_at,
         p.property_code,
         p.name AS property_name,
         u.unit_code,
         (
           SELECT count(*)::integer FROM public.attachments att
           WHERE att.organization_id = c.organization_id AND att.complaint_id = c.id
         ) AS attachment_count,
         (
           SELECT wo.status FROM public.work_orders wo
           WHERE wo.organization_id = c.organization_id AND wo.complaint_id = c.id
           ORDER BY wo.created_at DESC LIMIT 1
         ) AS latest_work_order_status,
         (
           SELECT a.status FROM public.appointments a
           WHERE a.organization_id = c.organization_id AND a.complaint_id = c.id
           ORDER BY a.created_at DESC LIMIT 1
         ) AS latest_appointment_status
       FROM public.complaints c
       JOIN public.properties p ON p.organization_id = c.organization_id AND p.id = c.property_id
       LEFT JOIN public.units u ON u.organization_id = c.organization_id AND u.id = c.unit_id
       WHERE c.organization_id = $1::uuid
         AND ($2::text IS NULL OR c.status = $2::text)
         AND ($3::text IS NULL OR c.urgency = $3::text)
         AND (
           $4::text IS NULL
           OR c.title ILIKE $4::text
           OR c.description ILIKE $4::text
           OR c.reference_code ILIKE $4::text
           OR p.property_code ILIKE $4::text
           OR COALESCE(u.unit_code, '') ILIKE $4::text
         )
       ORDER BY c.updated_at DESC, c.id ASC
       LIMIT $5::integer OFFSET $6::integer`,
      [actor.organizationId, status, urgency, search, pageSize, offset]
    );

    return {
      items: itemsRes.rows,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
  });
}

export async function getPortalCaseDetail(
  executor: PostgresExecutor,
  actor: ActorMembership,
  complaintId: string
): Promise<Record<string, unknown> | null> {
  const scoped = await executor.asActor(actor.userId, async (tx) => {
    const cmpRes = await tx.query(
      `SELECT c.*, p.property_code, p.name AS property_name, p.postal_code, p.city,
              p.emergency_contact_name, p.emergency_contact_phone,
              u.unit_code
       FROM public.complaints c
       JOIN public.properties p ON p.organization_id = c.organization_id AND p.id = c.property_id
       LEFT JOIN public.units u ON u.organization_id = c.organization_id AND u.id = c.unit_id
       WHERE c.organization_id = $1::uuid AND c.id = $2::uuid`,
      [actor.organizationId, complaintId]
    );
    const complaint = cmpRes.rows[0];
    if (!complaint) return null;

    const [woRes, apptRes, statusRes, attRes, msgRes, feedbackRes] = await Promise.all([
      actor.role === 'contractor'
        ? tx.query(
            'SELECT * FROM public.v_contractor_work_orders WHERE organization_id = $1::uuid AND complaint_id = $2::uuid ORDER BY created_at DESC',
            [actor.organizationId, complaintId]
          )
        : tx.query(
            'SELECT * FROM public.work_orders WHERE organization_id = $1::uuid AND complaint_id = $2::uuid ORDER BY created_at DESC',
            [actor.organizationId, complaintId]
          ),
      tx.query(
        'SELECT * FROM public.appointments WHERE organization_id = $1::uuid AND complaint_id = $2::uuid ORDER BY created_at DESC',
        [actor.organizationId, complaintId]
      ),
      tx.query(
        `SELECT * FROM public.status_events
         WHERE organization_id = $1::uuid
           AND (
             (entity_type = 'complaint' AND entity_id = $2::uuid)
             OR (entity_type = 'work_order' AND entity_id IN (
               SELECT id FROM public.work_orders WHERE organization_id = $1::uuid AND complaint_id = $2::uuid
             ))
             OR (entity_type = 'appointment' AND entity_id IN (
               SELECT id FROM public.appointments WHERE organization_id = $1::uuid AND complaint_id = $2::uuid
             ))
           )
         ORDER BY created_at ASC`,
        [actor.organizationId, complaintId]
      ),
      tx.query(
        'SELECT id, mime_type, byte_size, purpose, storage_path, created_at FROM public.attachments WHERE organization_id = $1::uuid AND complaint_id = $2::uuid ORDER BY created_at DESC',
        [actor.organizationId, complaintId]
      ),
      tx.query(
        `SELECT m.id, m.sender_role, m.sender_user_id, m.body, m.created_at
         FROM public.conversation_messages m
         JOIN public.conversations cv ON cv.organization_id = m.organization_id AND cv.id = m.conversation_id
         WHERE m.organization_id = $1::uuid AND cv.complaint_id = $2::uuid
         ORDER BY m.created_at ASC`,
        [actor.organizationId, complaintId]
      ),
      tx.query<CaseFeedbackRow>(
        'SELECT * FROM public.case_feedback WHERE organization_id = $1::uuid AND complaint_id = $2::uuid ORDER BY created_at DESC',
        [actor.organizationId, complaintId]
      )
    ]);

    return {
      complaint,
      workOrders: woRes.rows,
      appointments: apptRes.rows,
      timeline: statusRes.rows,
      attachments: attRes.rows,
      messages: msgRes.rows,
      feedback: feedbackRes.rows
    };
  });

  if (!scoped) return null;

  // Query contractor verified slots OUTSIDE the actor transaction (never nest transactions!)
  let availableRescheduleSlots: readonly QueryResultRow[] = [];
  const latestAppt = scoped.appointments[0] as { contractor_id?: string } | undefined;
  if (latestAppt?.contractor_id) {
    const slotRes = await executor.query(
      `SELECT id, starts_at, ends_at
       FROM public.contractor_availability
       WHERE organization_id = $1::uuid
         AND contractor_id = $2::uuid
         AND status = 'available'
         AND ends_at > now()
       ORDER BY starts_at ASC
       LIMIT 10`,
      [actor.organizationId, latestAppt.contractor_id]
    );
    availableRescheduleSlots = slotRes.rows;
  }

  return {
    ...scoped,
    availableRescheduleSlots
  };
}

export async function postPortalCaseMessage(
  executor: PostgresExecutor,
  actor: ActorMembership,
  params: {
    readonly complaintId: string;
    readonly body: string;
  }
): Promise<{ readonly messageId: string; readonly conversationId: string; readonly createdAt: string }> {
  const cleanBody = params.body.trim();
  if (cleanBody.length < 1 || cleanBody.length > 4000) {
    throw Object.assign(new Error('Message must be between 1 and 4000 characters.'), { status: 400 });
  }

  // Verify caller can access this complaint under RLS first
  const visible = await executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<{ id: string; tenant_user_id: string; reference_code: string; language: SupportedLanguage }>(
      'SELECT id, tenant_user_id, reference_code, language FROM public.complaints WHERE organization_id = $1::uuid AND id = $2::uuid',
      [actor.organizationId, params.complaintId]
    );
    return res.rows[0] ?? null;
  });
  if (!visible) {
    throw Object.assign(new Error('Complaint not found or access denied.'), { status: 404 });
  }

  const senderRole = actor.role === 'owner' ? 'manager' : actor.role;

  return executor.transaction(async (tx) => {
    const existingConv = await tx.query<{ id: string }>(
      `SELECT id FROM public.conversations
       WHERE organization_id = $1::uuid AND complaint_id = $2::uuid
       ORDER BY created_at ASC LIMIT 1`,
      [actor.organizationId, params.complaintId]
    );
    let conversationId = existingConv.rows[0]?.id;
    if (!conversationId) {
      const createdConv = await tx.query<{ id: string }>(
        `INSERT INTO public.conversations (organization_id, complaint_id, participant_user_id, channel, language, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'web_text', $4::text, 'open')
         RETURNING id`,
        [actor.organizationId, params.complaintId, visible.tenant_user_id, visible.language]
      );
      conversationId = createdConv.rows[0]?.id;
    }
    if (!conversationId) throw new Error('Could not resolve case conversation.');

    const msgRes = await tx.query<{ id: string; created_at: string }>(
      `INSERT INTO public.conversation_messages (
         organization_id, conversation_id, sender_user_id, sender_role, body
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text)
       RETURNING id, created_at`,
      [actor.organizationId, conversationId, actor.userId, senderRole, cleanBody]
    );
    const msg = msgRes.rows[0];
    if (!msg) throw new Error('Failed to persist case message.');

    // Notify counterparty in same committed transaction
    const notifKey = `notif:msg:${msg.id}`;
    if (senderRole === 'tenant') {
      const mgrs = await tx.query<{ user_id: string }>(
        `SELECT user_id FROM public.memberships
         WHERE organization_id = $1::uuid AND role IN ('owner', 'manager') AND status = 'active'`,
        [actor.organizationId]
      );
      for (const m of mgrs.rows) {
        await tx.query(
          `INSERT INTO public.notifications (
             organization_id, recipient_user_id, complaint_id, channel, title, body, delivery_status, idempotency_key
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'in_app', $4::text, $5::text, 'sent', $6::text)
           ON CONFLICT (organization_id, idempotency_key) DO NOTHING`,
          [
            actor.organizationId,
            m.user_id,
            params.complaintId,
            `New tenant message (${visible.reference_code})`,
            cleanBody.slice(0, 300),
            `${notifKey}:${m.user_id}`
          ]
        );
      }
    } else if (visible.tenant_user_id !== actor.userId) {
      await tx.query(
        `INSERT INTO public.notifications (
           organization_id, recipient_user_id, complaint_id, channel, title, body, delivery_status, idempotency_key
         ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'in_app', $4::text, $5::text, 'sent', $6::text)
         ON CONFLICT (organization_id, idempotency_key) DO NOTHING`,
        [
          actor.organizationId,
          visible.tenant_user_id,
          params.complaintId,
          `Case message update (${visible.reference_code})`,
          cleanBody.slice(0, 300),
          `${notifKey}:${visible.tenant_user_id}`
        ]
      );
    }

    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, $3::text, 'conversation.message_posted', 'complaint', $4::uuid, 'succeeded', $5::text, $6::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        senderRole,
        params.complaintId,
        `corr-msg-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ message_id: msg.id, conversation_id: conversationId })
      ]
    );

    return {
      messageId: msg.id,
      conversationId,
      createdAt: new Date(msg.created_at).toISOString()
    };
  });
}

export async function uploadPortalCaseEvidence(
  executor: PostgresExecutor,
  actor: ActorMembership,
  params: {
    readonly complaintId: string;
    readonly mimeType: string;
    readonly dataBase64: string;
    readonly purpose?: 'intake_evidence' | 'completion_evidence' | 'dispute_evidence' | 'other';
  }
): Promise<{ readonly attachmentId: string; readonly storagePath: string; readonly byteSize: number }> {
  const mime = params.mimeType.trim().toLowerCase();
  const ext = ALLOWED_EVIDENCE_MIMES.get(mime);
  if (!ext) {
    throw Object.assign(new Error('Unsupported evidence type. Allowed: JPEG, PNG, WebP, PDF.'), {
      status: 400
    });
  }
  const buf = Buffer.from(params.dataBase64, 'base64');
  if (buf.length === 0 || buf.length > MAX_EVIDENCE_BYTES) {
    throw Object.assign(new Error('Evidence file must be non-empty and at most 5 MB.'), {
      status: 400
    });
  }
  const hash = createHash('sha256').update(buf).digest('hex');
  const storagePath = `${actor.organizationId}/${params.complaintId}/evidence-${hash.slice(0, 16)}-${Date.now()}.${ext}`;

  return executor.asActor(actor.userId, async (tx) => {
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO public.attachments (
         organization_id, complaint_id, uploaded_by, storage_bucket, storage_path,
         mime_type, byte_size, sha256_hex, purpose
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'poppy-private-evidence', $4::text, $5::text, $6::integer, $7::text, $8::text)
       RETURNING id`,
      [
        actor.organizationId,
        params.complaintId,
        actor.userId,
        storagePath,
        mime,
        buf.length,
        hash,
        params.purpose ?? 'intake_evidence'
      ]
    );
    const row = inserted.rows[0];
    if (!row) throw new Error('Failed to save private evidence record.');
    return { attachmentId: row.id, storagePath, byteSize: buf.length };
  });
}

export async function submitTenantVerificationOrFeedback(
  executor: PostgresExecutor,
  actor: ActorMembership,
  params: {
    readonly complaintId: string;
    readonly action: 'verify_resolution' | 'reopen' | 'feedback';
    readonly expectedVersion: number;
    readonly rating?: number | null;
    readonly comment?: string | null;
    readonly idempotencyKey?: string;
  }
): Promise<{ readonly ok: boolean; readonly complaintStatus: ComplaintStatus; readonly feedbackId: string }> {
  if (actor.role === 'contractor') {
    throw Object.assign(
      new Error('Forbidden: contractors cannot verify resolution or submit tenant feedback.'),
      { status: 403 }
    );
  }

  const idem = params.idempotencyKey ?? `fb:${params.complaintId}:${params.action}:${Date.now()}`;
  const corr = `corr-fb-${randomBytes(5).toString('hex')}`;

  // Ensure caller can access complaint under RLS
  const caseCtx = await executor.asActor(actor.userId, async (tx) => {
    const cRes = await tx.query<{
      id: string;
      status: ComplaintStatus;
      version: number;
      tenant_user_id: string;
    }>(
      'SELECT id, status, version, tenant_user_id FROM public.complaints WHERE organization_id = $1::uuid AND id = $2::uuid',
      [actor.organizationId, params.complaintId]
    );
    const cmp = cRes.rows[0];
    if (!cmp) return null;
    const woRes = await tx.query<{ id: string; status: string; version: number }>(
      'SELECT id, status, version FROM public.work_orders WHERE organization_id = $1::uuid AND complaint_id = $2::uuid ORDER BY created_at DESC LIMIT 1',
      [actor.organizationId, params.complaintId]
    );
    return { complaint: cmp, workOrder: woRes.rows[0] ?? null };
  });

  if (!caseCtx) {
    throw Object.assign(new Error('Complaint not found or access denied.'), { status: 404 });
  }
  if (actor.role === 'tenant' && caseCtx.complaint.tenant_user_id !== actor.userId) {
    throw Object.assign(new Error('Forbidden: tenant does not own this complaint.'), { status: 403 });
  }

  let nextStatus: ComplaintStatus = caseCtx.complaint.status;

  if (params.action === 'verify_resolution') {
    if (caseCtx.complaint.status !== 'awaiting_verification') {
      throw Object.assign(
        new Error('Case must be awaiting_verification with contractor completion before confirming resolution.'),
        { status: 409 }
      );
    }
    if (caseCtx.workOrder && caseCtx.workOrder.status === 'awaiting_verification') {
      const res = await advanceWorkOrderExecution(executor, {
        organizationId: actor.organizationId,
        workOrderId: caseCtx.workOrder.id,
        actorUserId: actor.userId,
        actorType: actor.role === 'owner' ? 'manager' : actor.role,
        action: 'mark_resolved',
        expectedWorkOrderVersion: Number(caseCtx.workOrder.version),
        summary: params.comment ?? 'Tenant verified resolution',
        idempotencyKey: `verify:${idem}`,
        correlationId: corr
      });
      nextStatus = res.complaintStatus;
    } else {
      const tr = await transitionComplaintStatusAtomic(executor, {
        organizationId: actor.organizationId,
        complaintId: params.complaintId,
        actorUserId: actor.userId,
        actorType: actor.role === 'owner' ? 'manager' : actor.role,
        expectedVersion: params.expectedVersion,
        toStatus: 'resolved',
        reason: params.comment ?? 'Tenant verified resolution',
        idempotencyKey: `verify:${idem}`,
        correlationId: corr
      });
      nextStatus = tr.toStatus;
    }
  } else if (params.action === 'reopen') {
    if (!['awaiting_verification', 'resolved', 'scheduled', 'in_progress'].includes(caseCtx.complaint.status)) {
      throw Object.assign(
        new Error(`Case in status "${caseCtx.complaint.status}" cannot be reopened from this flow.`),
        { status: 409 }
      );
    }
    const tr = await transitionComplaintStatusAtomic(executor, {
      organizationId: actor.organizationId,
      complaintId: params.complaintId,
      actorUserId: actor.userId,
      actorType: actor.role === 'owner' ? 'manager' : actor.role,
      expectedVersion: params.expectedVersion,
      toStatus: 'escalated',
      reason: params.comment?.trim() || 'Tenant reopened case: issue not resolved',
      idempotencyKey: `reopen:${idem}`,
      correlationId: corr
    });
    nextStatus = tr.toStatus;

    // Also add manager exception approval so reopened dispute lands in exception queue
    await executor.query(
      `INSERT INTO public.approvals (
         organization_id, complaint_id, work_order_id, approval_type, status,
         requested_by_user_id, request_summary
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'manual_escalation', 'pending', $4::uuid, $5::text)`,
      [
        actor.organizationId,
        params.complaintId,
        caseCtx.workOrder?.id ?? null,
        actor.userId,
        `Tenant reopened complaint: ${(params.comment?.trim() || 'Resolution disputed').slice(0, 600)}`
      ]
    );
  }

  const fbRow = await executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO public.case_feedback (
         organization_id, complaint_id, work_order_id, submitted_by_user_id,
         action, rating, comment, correlation_id, idempotency_key
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::integer, $7::text, $8::text, $9::text)
       ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET comment = EXCLUDED.comment
       RETURNING id`,
      [
        actor.organizationId,
        params.complaintId,
        caseCtx.workOrder?.id ?? null,
        actor.userId,
        params.action,
        params.rating ?? null,
        params.comment ?? null,
        corr,
        idem
      ]
    );
    return res.rows[0];
  });
  if (!fbRow) throw new Error('Failed to save feedback record.');

  return { ok: true, complaintStatus: nextStatus, feedbackId: fbRow.id };
}

export async function getNotificationsAndPreferences(
  executor: PostgresExecutor,
  actor: ActorMembership
): Promise<{
  readonly unreadCount: number;
  readonly notifications: readonly QueryResultRow[];
  readonly preferences: NotificationPreferenceRow;
}> {
  return executor.asActor(actor.userId, async (tx) => {
    const [notifsRes, prefRes] = await Promise.all([
      tx.query(
        `SELECT id, complaint_id, work_order_id, channel, title, body, delivery_status, read_at, created_at
         FROM public.notifications
         WHERE organization_id = $1::uuid AND recipient_user_id = $2::uuid
         ORDER BY created_at DESC
         LIMIT 50`,
        [actor.organizationId, actor.userId]
      ),
      tx.query<NotificationPreferenceRow>(
        `SELECT * FROM public.notification_preferences
         WHERE organization_id = $1::uuid AND user_id = $2::uuid`,
        [actor.organizationId, actor.userId]
      )
    ]);

    let pref = prefRes.rows[0];
    if (!pref) {
      const inserted = await tx.query<NotificationPreferenceRow>(
        `INSERT INTO public.notification_preferences (organization_id, user_id)
         VALUES ($1::uuid, $2::uuid)
         ON CONFLICT (organization_id, user_id) DO UPDATE SET updated_at = now()
         RETURNING *`,
        [actor.organizationId, actor.userId]
      );
      pref = inserted.rows[0];
    }

    const unreadCount = notifsRes.rows.filter((n) => n.read_at === null).length;
    return {
      unreadCount,
      notifications: notifsRes.rows,
      preferences: pref!
    };
  });
}

export async function markPortalNotificationRead(
  executor: PostgresExecutor,
  actor: ActorMembership,
  notificationId: string | 'all'
): Promise<{ readonly updated: number }> {
  return executor.asActor(actor.userId, async (tx) => {
    const res =
      notificationId === 'all'
        ? await tx.query(
            `UPDATE public.notifications
             SET read_at = now(), delivery_status = 'read', updated_at = now()
             WHERE organization_id = $1::uuid AND recipient_user_id = $2::uuid AND read_at IS NULL`,
            [actor.organizationId, actor.userId]
          )
        : await tx.query(
            `UPDATE public.notifications
             SET read_at = now(), delivery_status = 'read', updated_at = now()
             WHERE organization_id = $1::uuid AND recipient_user_id = $2::uuid AND id = $3::uuid`,
            [actor.organizationId, actor.userId, notificationId]
          );
    return { updated: res.rowCount };
  });
}

export async function updatePortalPreferences(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly inAppEnabled?: boolean;
    readonly pushEnabled?: boolean;
    readonly emailEnabled?: boolean;
    readonly urgentOnly?: boolean;
    readonly quietHoursStart?: string | null;
    readonly quietHoursEnd?: string | null;
    readonly preferredLanguage?: SupportedLanguage;
  }
): Promise<{ readonly preferences: NotificationPreferenceRow; readonly preferredLanguage?: SupportedLanguage }> {
  return executor.asActor(actor.userId, async (tx) => {
    if (input.preferredLanguage) {
      await tx.query(
        'UPDATE public.profiles SET preferred_language = $2::text, version = version + 1, updated_at = now() WHERE id = $1::uuid',
        [actor.userId, input.preferredLanguage]
      );
    }

    const prefRes = await tx.query<NotificationPreferenceRow>(
      `INSERT INTO public.notification_preferences (
         organization_id, user_id, in_app_enabled, push_enabled, email_enabled,
         urgent_only, quiet_hours_start, quiet_hours_end
       ) VALUES ($1::uuid, $2::uuid, COALESCE($3::boolean, true), COALESCE($4::boolean, false),
                 COALESCE($5::boolean, false), COALESCE($6::boolean, false), $7::text, $8::text)
       ON CONFLICT (organization_id, user_id) DO UPDATE SET
         in_app_enabled = COALESCE($3::boolean, public.notification_preferences.in_app_enabled),
         push_enabled = COALESCE($4::boolean, public.notification_preferences.push_enabled),
         email_enabled = COALESCE($5::boolean, public.notification_preferences.email_enabled),
         urgent_only = COALESCE($6::boolean, public.notification_preferences.urgent_only),
         quiet_hours_start = CASE WHEN $9::boolean THEN $7::text ELSE public.notification_preferences.quiet_hours_start END,
         quiet_hours_end = CASE WHEN $10::boolean THEN $8::text ELSE public.notification_preferences.quiet_hours_end END,
         version = public.notification_preferences.version + 1,
         updated_at = now()
       RETURNING *`,
      [
        actor.organizationId,
        actor.userId,
        input.inAppEnabled ?? null,
        input.pushEnabled ?? null,
        input.emailEnabled ?? null,
        input.urgentOnly ?? null,
        input.quietHoursStart ?? null,
        input.quietHoursEnd ?? null,
        input.quietHoursStart !== undefined,
        input.quietHoursEnd !== undefined
      ]
    );

    return {
      preferences: prefRes.rows[0]!,
      preferredLanguage: input.preferredLanguage
    };
  });
}

// ---------------------------------------------------------------------------
// Contractor Portal Operations
// ---------------------------------------------------------------------------
export async function getContractorPortalOverview(
  executor: PostgresExecutor,
  actor: ActorMembership,
  contractorId: string | null,
  filters: { readonly q?: string; readonly status?: string; readonly page?: number; readonly pageSize?: number } = {}
): Promise<Record<string, unknown>> {
  assertContractor(actor);
  const inbox = await listContractorJobInbox(executor, actor.userId);
  const q = filters.q?.trim().toLowerCase() ?? '';
  const statusFilter = filters.status && filters.status !== 'all' ? filters.status : '';
  const page = Math.max(1, Math.trunc(filters.page ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.trunc(filters.pageSize ?? 10)));

  const filtered = inbox.workOrders.filter((w) => {
    if (statusFilter && w.work_order_status !== statusFilter) return false;
    if (
      q &&
      !`${w.reference_code} ${w.complaint_title} ${w.scope_summary} ${w.trade} ${w.property_name}`
        .toLowerCase()
        .includes(q)
    ) {
      return false;
    }
    return true;
  });

  const pagedWorkOrders = filtered.slice((page - 1) * pageSize, page * pageSize);

  const [slots, appointments] = await executor.asActor(actor.userId, async (tx) => {
    const sRes = contractorId
      ? await tx.query(
          `SELECT id, starts_at, ends_at, status, version
           FROM public.contractor_availability
           WHERE organization_id = $1::uuid AND contractor_id = $2::uuid
           ORDER BY starts_at ASC`,
          [actor.organizationId, contractorId]
        )
      : { rows: [] };
    const aRes = await tx.query(
      `SELECT a.id, a.complaint_id, a.work_order_id, a.status, a.starts_at, a.ends_at, a.version,
              c.reference_code, c.title AS complaint_title
       FROM public.appointments a
       JOIN public.complaints c ON c.organization_id = a.organization_id AND c.id = a.complaint_id
       WHERE a.organization_id = $1::uuid
       ORDER BY a.starts_at ASC`,
      [actor.organizationId]
    );
    return [sRes.rows, aRes.rows] as const;
  });

  return {
    contractorId,
    pendingOffers: inbox.pendingOffers,
    workOrders: pagedWorkOrders,
    workOrdersTotal: filtered.length,
    page,
    pageSize,
    totalPages: Math.max(1, Math.ceil(filtered.length / pageSize)),
    availabilitySlots: slots,
    appointments,
    financeDeferredNotice:
      'Invoice submission & payments are deferred per owner directive (FEATURE_FINANCE_MODULE=false).'
  };
}

export async function addContractorAvailabilitySlot(
  executor: PostgresExecutor,
  actor: ActorMembership,
  contractorId: string,
  input: { readonly startsAt: string; readonly endsAt: string }
): Promise<QueryResultRow> {
  assertContractor(actor);
  if (Date.parse(input.endsAt) <= Date.parse(input.startsAt)) {
    throw Object.assign(new Error('End time must be after start time.'), { status: 400 });
  }
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `INSERT INTO public.contractor_availability (organization_id, contractor_id, starts_at, ends_at, status)
       VALUES ($1::uuid, $2::uuid, $3::timestamptz, $4::timestamptz, 'available')
       RETURNING id, starts_at, ends_at, status, version`,
      [actor.organizationId, contractorId, input.startsAt, input.endsAt]
    );
    return res.rows[0]!;
  });
}

export async function updateContractorAvailabilitySlot(
  executor: PostgresExecutor,
  actor: ActorMembership,
  contractorId: string,
  input: { readonly slotId: string; readonly status: 'available' | 'unavailable'; readonly expectedVersion: number }
): Promise<QueryResultRow> {
  assertContractor(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `UPDATE public.contractor_availability
       SET status = $4::text, version = version + 1, updated_at = now()
       WHERE organization_id = $1::uuid AND contractor_id = $2::uuid AND id = $3::uuid
         AND status <> 'booked' AND version = $5::integer
       RETURNING id, starts_at, ends_at, status, version`,
      [actor.organizationId, contractorId, input.slotId, input.status, input.expectedVersion]
    );
    const row = res.rows[0];
    if (!row) {
      throw Object.assign(
        new Error('Slot cannot be modified (already booked, version mismatch, or not found).'),
        { status: 409 }
      );
    }
    return row;
  });
}

// ---------------------------------------------------------------------------
// Manager Portal Operations (Strictly Enforced Manager/Owner Role)
// ---------------------------------------------------------------------------
export async function getManagerPortalOverview(
  executor: PostgresExecutor,
  actor: ActorMembership
): Promise<Record<string, unknown>> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const [slaRes, policyRes, syncRes, propertiesRes, membersRes, invitesRes, vendorsRes, exceptionsRes] =
      await Promise.all([
        tx.query('SELECT * FROM public.v_manager_sla_dashboard WHERE organization_id = $1::uuid', [
          actor.organizationId
        ]),
        tx.query(
          'SELECT * FROM public.policies WHERE organization_id = $1::uuid AND is_active = true ORDER BY created_at DESC LIMIT 1',
          [actor.organizationId]
        ),
        tx.query('SELECT * FROM public.v_data_sync_health WHERE organization_id = $1::uuid', [
          actor.organizationId
        ]),
        tx.query(
          `SELECT p.*, (
             SELECT coalesce(jsonb_agg(jsonb_build_object('id', u.id, 'unit_code', u.unit_code, 'floor', u.floor) ORDER BY u.unit_code), '[]'::jsonb)
             FROM public.units u WHERE u.organization_id = p.organization_id AND u.property_id = p.id
           ) AS units
           FROM public.properties p
           WHERE p.organization_id = $1::uuid
           ORDER BY p.property_code ASC`,
          [actor.organizationId]
        ),
        tx.query(
          `SELECT m.id, m.user_id, m.role, m.status, m.version, p.email, p.username, p.full_name, p.is_demo_account
           FROM public.memberships m
           JOIN public.profiles p ON p.id = m.user_id
           WHERE m.organization_id = $1::uuid
           ORDER BY m.role ASC, p.full_name ASC`,
          [actor.organizationId]
        ),
        tx.query<OrganizationInviteRow>(
          `SELECT id, organization_id, email, role, unit_id, company_name, status, invited_by_user_id, expires_at, accepted_at, created_at
           FROM public.organization_invites
           WHERE organization_id = $1::uuid
           ORDER BY created_at DESC LIMIT 30`,
          [actor.organizationId]
        ),
        tx.query(
          `SELECT c.id, c.user_id, c.company_name, c.is_approved, c.service_postal_prefixes,
                  c.insurance_verified_until, c.qualification_metadata, c.version,
                  p.username, p.full_name,
                  (
                    SELECT coalesce(array_agg(cs.trade ORDER BY cs.trade), ARRAY[]::text[])
                    FROM public.contractor_skills cs
                    WHERE cs.organization_id = c.organization_id AND cs.contractor_id = c.id
                  ) AS trades
           FROM public.contractors c
           JOIN public.profiles p ON p.id = c.user_id
           WHERE c.organization_id = $1::uuid
           ORDER BY c.company_name ASC`,
          [actor.organizationId]
        ),
        tx.query('SELECT * FROM public.v_manager_exception_queue ORDER BY created_at DESC')
      ]);

    return {
      slaDashboard: slaRes.rows[0] ?? null,
      activePolicy: policyRes.rows[0] ?? null,
      syncHealth: syncRes.rows[0] ?? null,
      properties: propertiesRes.rows,
      memberships: membersRes.rows,
      invites: invitesRes.rows,
      vendors: vendorsRes.rows,
      exceptions: exceptionsRes.rows,
      financeDeferred: true
    };
  });
}

export async function createManagerProperty(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly propertyCode: string;
    readonly name: string;
    readonly streetAddress: string;
    readonly postalCode: string;
    readonly city: string;
    readonly emergencyContactName?: string | null;
    readonly emergencyContactPhone?: string | null;
  }
): Promise<QueryResultRow> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `INSERT INTO public.properties (
         organization_id, property_code, name, street_address, postal_code, city,
         emergency_contact_name, emergency_contact_phone
       ) VALUES ($1::uuid, $2::text, $3::text, $4::text, $5::text, $6::text, $7::text, $8::text)
       RETURNING *`,
      [
        actor.organizationId,
        input.propertyCode.trim().toUpperCase(),
        input.name.trim(),
        input.streetAddress.trim(),
        input.postalCode.trim(),
        input.city.trim(),
        input.emergencyContactName ?? null,
        input.emergencyContactPhone ?? null
      ]
    );
    const created = res.rows[0]!;
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'property.created', 'property', $3::uuid, 'succeeded', $4::text, $5::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        created.id,
        `corr-prop-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ property_code: created.property_code })
      ]
    );
    return created;
  });
}

export async function createManagerUnit(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: { readonly propertyId: string; readonly unitCode: string; readonly floor?: string | null }
): Promise<QueryResultRow> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `INSERT INTO public.units (organization_id, property_id, unit_code, floor)
       VALUES ($1::uuid, $2::uuid, $3::text, $4::text)
       RETURNING *`,
      [actor.organizationId, input.propertyId, input.unitCode.trim(), input.floor ?? null]
    );
    return res.rows[0]!;
  });
}

export async function createManagerInvite(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly email: string;
    readonly role: 'manager' | 'contractor' | 'tenant';
    readonly unitId?: string | null;
    readonly companyName?: string | null;
  }
): Promise<{ readonly invite: OrganizationInviteRow; readonly inviteCode: string }> {
  assertManager(actor);
  const rawCode = randomBytes(24).toString('base64url');
  const tokenHash = createHash('sha256').update(rawCode).digest('hex');
  const expiresAt = new Date(Date.now() + 7 * 86_400_000).toISOString();

  const invite = await executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<OrganizationInviteRow>(
      `INSERT INTO public.organization_invites (
         organization_id, email, role, unit_id, company_name, token_hash, invited_by_user_id, expires_at
       ) VALUES ($1::uuid, $2::text, $3::text, $4::uuid, $5::text, $6::text, $7::uuid, $8::timestamptz)
       RETURNING id, organization_id, email, role, unit_id, company_name, status, invited_by_user_id, expires_at, accepted_at, created_at`,
      [
        actor.organizationId,
        input.email.trim().toLowerCase(),
        input.role,
        input.unitId ?? null,
        input.companyName ?? null,
        tokenHash,
        actor.userId,
        expiresAt
      ]
    );
    const created = res.rows[0]!;
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'organization.invite_created', 'organization_invite', $3::uuid, 'succeeded', $4::text, $5::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        created.id,
        `corr-inv-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ email: created.email, role: created.role })
      ]
    );
    return created;
  });

  return { invite, inviteCode: rawCode };
}

export async function acceptPortalInvite(executor: PostgresExecutor, user: { id: string; email: string; handle: string }, code: string, allowDemo: boolean) {
  const invalid = () => Object.assign(new Error('This invitation is unavailable for this account.'), { status: 403 });
  const digest = createHash('sha256').update(code).digest('hex');
  return executor.transaction(async tx => {
    const { rows } = await tx.query<OrganizationInviteRow & { is_demo: boolean }>(
      `SELECT i.*, o.is_demo FROM public.organization_invites i JOIN public.organizations o ON o.id=i.organization_id
       WHERE i.token_hash=$1 AND i.email=$2 AND i.status='pending' AND i.expires_at>now()
       AND EXISTS (SELECT 1 FROM public.memberships m WHERE m.organization_id=i.organization_id
         AND m.user_id=i.invited_by_user_id AND m.role IN ('manager','owner') AND m.status='active')
       FOR UPDATE OF i`, [digest, user.email.toLowerCase()]
    );
    const invite = rows[0];
    if (!invite || (invite.is_demo && !allowDemo)) throw invalid();
    await tx.query(`INSERT INTO public.profiles(id,email,username,full_name,is_demo_account)
      VALUES ($1,$2,$3,$3,$4) ON CONFLICT DO NOTHING`, [user.id, user.email, user.handle, invite.is_demo]);
    const profile = await tx.query('SELECT id FROM public.profiles WHERE id=$1 AND email=$2 AND is_active=true', [user.id, user.email]);
    if (!profile.rows.length) throw invalid();
    const membership = await tx.query(`INSERT INTO public.memberships(organization_id,user_id,role,status,granted_by)
      VALUES ($1,$2,$3,'active',$4) ON CONFLICT (organization_id,user_id) DO NOTHING RETURNING id`,
      [invite.organization_id, user.id, invite.role, invite.invited_by_user_id]);
    if (!membership.rows.length) throw Object.assign(new Error('Contact the manager to change an existing membership.'), { status: 409 });
    if (invite.role === 'contractor') {
      await tx.query('INSERT INTO public.contractors(organization_id,user_id,company_name) VALUES ($1,$2,$3)', [invite.organization_id,user.id,invite.company_name || user.handle]);
    } else if (invite.role === 'tenant' && invite.unit_id) {
      await tx.query('INSERT INTO public.tenancies(organization_id,unit_id,tenant_user_id,starts_at) VALUES ($1,$2,$3,now())', [invite.organization_id,invite.unit_id,user.id]);
    }
    await tx.query("UPDATE public.organization_invites SET status='accepted',accepted_at=now(),updated_at=now() WHERE id=$1", [invite.id]);
    return { organizationId: invite.organization_id, role: invite.role };
  });
}

export async function updateManagerMembership(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly membershipId: string;
    readonly role?: 'manager' | 'contractor' | 'tenant';
    readonly status?: 'active' | 'suspended' | 'revoked';
  }
): Promise<QueryResultRow> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `UPDATE public.memberships
       SET role = COALESCE($3::text, role),
           status = COALESCE($4::text, status),
           version = version + 1,
           updated_at = now()
       WHERE organization_id = $1::uuid AND id = $2::uuid AND user_id <> $5::uuid
       RETURNING id, user_id, role, status, version`,
      [actor.organizationId, input.membershipId, input.role ?? null, input.status ?? null, actor.userId]
    );
    const row = res.rows[0];
    if (!row) {
      throw Object.assign(new Error('Membership not found or cannot self-modify own role.'), { status: 400 });
    }
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'membership.updated', 'membership', $3::uuid, 'succeeded', $4::text, $5::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        row.id,
        `corr-mem-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ role: row.role, status: row.status })
      ]
    );
    return row;
  });
}

export async function updateManagerContractorApproval(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly contractorId: string;
    readonly isApproved: boolean;
    readonly trades?: readonly string[];
    readonly expectedVersion?: number;
    readonly servicePostalPrefixes?: readonly string[];
  }
): Promise<QueryResultRow> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `UPDATE public.contractors
       SET is_approved = $3::boolean,
           service_postal_prefixes = COALESCE($4::text[], service_postal_prefixes),
           version = version + 1,
           updated_at = now()
       WHERE organization_id = $1::uuid AND id = $2::uuid
         AND ($5::integer IS NULL OR version = $5::integer)
       RETURNING id, company_name, is_approved, service_postal_prefixes, version`,
      [actor.organizationId, input.contractorId, input.isApproved, input.servicePostalPrefixes ?? null, input.expectedVersion ?? null]
    );
    const row = res.rows[0];
    if (!row) throw Object.assign(new Error('Refresh the contractor details before saving.'), { status: 409 });
    if (input.trades) {
      await tx.query(`DELETE FROM public.contractor_skills WHERE organization_id=$1 AND contractor_id=$2
        AND NOT (trade=ANY($3::text[]))`, [actor.organizationId,input.contractorId,input.trades]);
      await tx.query(`INSERT INTO public.contractor_skills (organization_id, contractor_id, trade)
        SELECT $1::uuid,$2::uuid,trade FROM unnest($3::text[]) AS trade
        ON CONFLICT (organization_id,contractor_id,trade) DO NOTHING`, [actor.organizationId,input.contractorId,input.trades]);
    }
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'contractor.approval_updated', 'contractor', $3::uuid, 'succeeded', $4::text, $5::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        row.id,
        `corr-ven-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ is_approved: row.is_approved, trades: input.trades, servicePostalPrefixes: input.servicePostalPrefixes })
      ]
    );
    return row;
  });
}

export async function updateManagerPolicy(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly autonomyMode?: 'routine_preauthorized_only' | 'assist_only' | 'disabled';
    readonly maxPreauthorizedSpendCents?: number;
    readonly slaEmergencyMinutes?: number;
    readonly slaUrgentMinutes?: number;
    readonly slaRoutineHours?: number;
  }
): Promise<QueryResultRow> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `UPDATE public.policies
       SET autonomy_mode = COALESCE($2::text, autonomy_mode),
           max_preauthorized_spend_cents = COALESCE($3::integer, max_preauthorized_spend_cents),
           sla_emergency_minutes = COALESCE($4::integer, sla_emergency_minutes),
           sla_urgent_minutes = COALESCE($5::integer, sla_urgent_minutes),
           sla_routine_hours = COALESCE($6::integer, sla_routine_hours),
           version = version + 1,
           updated_at = now()
       WHERE organization_id = $1::uuid AND is_active = true
       RETURNING *`,
      [
        actor.organizationId,
        input.autonomyMode ?? null,
        input.maxPreauthorizedSpendCents ?? null,
        input.slaEmergencyMinutes ?? null,
        input.slaUrgentMinutes ?? null,
        input.slaRoutineHours ?? null
      ]
    );
    const row = res.rows[0];
    if (!row) throw Object.assign(new Error('Active organization policy not found.'), { status: 404 });
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, policy_version, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'policy.updated', 'policy', $3::uuid, 'succeeded', $4::text, $5::text, $6::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        row.id,
        row.policy_version,
        `corr-pol-${randomBytes(4).toString('hex')}`,
        JSON.stringify({
          autonomy_mode: row.autonomy_mode,
          max_preauthorized_spend_cents: row.max_preauthorized_spend_cents
        })
      ]
    );
    return row;
  });
}

export async function setOrganizationAutonomySwitch(
  executor: PostgresExecutor,
  actor: ActorMembership,
  autonomyEnabled: boolean
): Promise<{ readonly organizationId: string; readonly autonomyEnabled: boolean; readonly version: number }> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<{ id: string; autonomy_enabled: boolean; version: number }>(
      `UPDATE public.organizations
       SET autonomy_enabled = $2::boolean, version = version + 1, updated_at = now()
       WHERE id = $1::uuid
       RETURNING id, autonomy_enabled, version`,
      [actor.organizationId, autonomyEnabled]
    );
    const row = res.rows[0];
    if (!row) throw Object.assign(new Error('Organization not found.'), { status: 404 });
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'organization.autonomy_toggled', 'organization', $1::uuid, 'succeeded', $3::text, $4::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        `corr-auto-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ autonomy_enabled: row.autonomy_enabled })
      ]
    );
    return {
      organizationId: row.id,
      autonomyEnabled: Boolean(row.autonomy_enabled),
      version: Number(row.version)
    };
  });
}

export async function setCaseAutonomyOverride(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly complaintId: string;
    readonly autonomyOverride: boolean | null;
    readonly expectedVersion: number;
  }
): Promise<{ readonly complaintId: string; readonly autonomyOverride: boolean | null; readonly version: number }> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<{ id: string; autonomy_override: boolean | null; version: number }>(
      `UPDATE public.complaints
       SET autonomy_override = $3::boolean, version = version + 1, updated_at = now()
       WHERE organization_id = $1::uuid AND id = $2::uuid AND version = $4::integer
       RETURNING id, autonomy_override, version`,
      [actor.organizationId, input.complaintId, input.autonomyOverride, input.expectedVersion]
    );
    const row = res.rows[0];
    if (!row) {
      throw Object.assign(
        new Error('Complaint not found or optimistic concurrency version mismatch.'),
        { status: 409 }
      );
    }
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'complaint.autonomy_override_updated', 'complaint', $3::uuid, 'succeeded', $4::text, $5::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        row.id,
        `corr-cauto-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ autonomy_override: row.autonomy_override })
      ]
    );
    return {
      complaintId: row.id,
      autonomyOverride: row.autonomy_override,
      version: Number(row.version)
    };
  });
}

export async function decideManagerApproval(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly approvalId: string;
    readonly decision: 'approved' | 'rejected';
    readonly note?: string | null;
  }
): Promise<QueryResultRow> {
  assertManager(actor);
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query(
      `UPDATE public.approvals
       SET status = $3::text,
           decided_by_user_id = $4::uuid,
           decision_note = $5::text,
           decided_at = now(),
           version = version + 1
       WHERE organization_id = $1::uuid AND id = $2::uuid AND status = 'pending'
       RETURNING *`,
      [actor.organizationId, input.approvalId, input.decision, actor.userId, input.note ?? null]
    );
    const row = res.rows[0];
    if (!row) throw Object.assign(new Error('Pending approval not found.'), { status: 404 });
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'approval.decided', 'approval', $3::uuid, 'succeeded', $4::text, $5::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        row.id,
        `corr-appr-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ decision: row.status, note: input.note ?? null })
      ]
    );
    return row;
  });
}

export async function listManagerAuditEvents(
  executor: PostgresExecutor,
  actor: ActorMembership,
  filters: { readonly q?: string; readonly page?: number; readonly pageSize?: number } = {}
): Promise<{ readonly items: readonly QueryResultRow[]; readonly total: number; readonly page: number; readonly totalPages: number }> {
  assertManager(actor);
  const page = Math.max(1, Math.trunc(filters.page ?? 1));
  const pageSize = Math.min(50, Math.max(1, Math.trunc(filters.pageSize ?? 15)));
  const offset = (page - 1) * pageSize;
  const search = filters.q?.trim() ? `%${filters.q.trim()}%` : null;

  return executor.asActor(actor.userId, async (tx) => {
    const countRes = await tx.query<{ cnt: number }>(
      `SELECT count(*)::integer AS cnt FROM public.audit_events
       WHERE organization_id = $1::uuid
         AND ($2::text IS NULL OR action ILIKE $2::text OR entity_type ILIKE $2::text OR outcome ILIKE $2::text)`,
      [actor.organizationId, search]
    );
    const total = Number(countRes.rows[0]?.cnt ?? 0);
    const itemsRes = await tx.query(
      `SELECT id, actor_type, action, entity_type, entity_id, outcome, policy_version, correlation_id, metadata, created_at
       FROM public.audit_events
       WHERE organization_id = $1::uuid
         AND ($2::text IS NULL OR action ILIKE $2::text OR entity_type ILIKE $2::text OR outcome ILIKE $2::text)
       ORDER BY created_at DESC
       LIMIT $3::integer OFFSET $4::integer`,
      [actor.organizationId, search, pageSize, offset]
    );
    return {
      items: itemsRes.rows,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / pageSize))
    };
  });
}
