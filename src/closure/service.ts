import { createHash, randomBytes } from 'node:crypto';
import type {
  ActorMembership,
  CaseClosureSummaryRow,
  ComplaintStatus,
  OpsReportCategoryRow,
  OpsReportOverviewRow,
  PostgresExecutor,
  QueryResultRow
} from '../db/types.ts';

const ALLOWED_DISPUTE_MIMES = new Map<string, string>([
  ['image/jpeg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['application/pdf', 'pdf']
]);
const MAX_DISPUTE_EVIDENCE_BYTES = 5 * 1024 * 1024;

function assertManager(actor: ActorMembership): void {
  if (actor.role !== 'manager' && actor.role !== 'owner') {
    throw Object.assign(new Error('Forbidden: manager membership required.'), { status: 403 });
  }
}

export async function requestExceptionClosureApproval(
  executor: PostgresExecutor,
  managerActor: ActorMembership,
  input: {
    readonly complaintId: string;
    readonly reason: string;
  }
): Promise<{ readonly approvalId: string; readonly status: 'pending' }> {
  assertManager(managerActor);
  const reason = input.reason.trim();
  if (reason.length < 10) {
    throw Object.assign(
      new Error('Exception closure justification must be at least 10 characters.'),
      { status: 400 }
    );
  }

  return executor.asActor(managerActor.userId, async (tx) => {
    const cmpRes = await tx.query<{ id: string }>(
      'SELECT id FROM public.complaints WHERE organization_id = $1::uuid AND id = $2::uuid',
      [managerActor.organizationId, input.complaintId]
    );
    if (!cmpRes.rows[0]) {
      throw Object.assign(new Error('Complaint not found in organization.'), { status: 404 });
    }
    const woRes = await tx.query<{ id: string }>(
      'SELECT id FROM public.work_orders WHERE organization_id = $1::uuid AND complaint_id = $2::uuid ORDER BY created_at DESC LIMIT 1',
      [managerActor.organizationId, input.complaintId]
    );
    const inserted = await tx.query<{ id: string }>(
      `INSERT INTO public.approvals (
         organization_id, complaint_id, work_order_id, approval_type, status,
         requested_by_user_id, request_summary
       ) VALUES ($1::uuid, $2::uuid, $3::uuid, 'exception_closure', 'pending', $4::uuid, $5::text)
       RETURNING id`,
      [
        managerActor.organizationId,
        input.complaintId,
        woRes.rows[0]?.id ?? null,
        managerActor.userId,
        reason.slice(0, 1000)
      ]
    );
    const approvalId = inserted.rows[0]!.id;
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'closure.exception_requested', 'complaint', $3::uuid, 'escalated', $4::text, $5::jsonb)`,
      [
        managerActor.organizationId,
        managerActor.userId,
        input.complaintId,
        `corr-exc-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ approval_id: approvalId })
      ]
    );
    return { approvalId, status: 'pending' as const };
  });
}

export async function approveExceptionClosure(
  executor: PostgresExecutor,
  managerActor: ActorMembership,
  input: {
    readonly approvalId: string;
    readonly decisionNote: string;
  }
): Promise<{ readonly approvalId: string; readonly status: 'approved' }> {
  assertManager(managerActor);
  const note = input.decisionNote.trim();
  if (note.length < 5) {
    throw Object.assign(new Error('Approval decision note must be at least 5 characters.'), {
      status: 400
    });
  }

  return executor.asActor(managerActor.userId, async (tx) => {
    const res = await tx.query<{ id: string; complaint_id: string | null }>(
      `UPDATE public.approvals
       SET status = 'approved',
           decided_by_user_id = $3::uuid,
           decision_note = $4::text,
           decided_at = now(),
           version = version + 1
       WHERE organization_id = $1::uuid
         AND id = $2::uuid
         AND approval_type = 'exception_closure'
         AND status = 'pending'
       RETURNING id, complaint_id`,
      [managerActor.organizationId, input.approvalId, managerActor.userId, note.slice(0, 1000)]
    );
    const row = res.rows[0];
    if (!row) {
      throw Object.assign(new Error('Pending exception_closure approval not found.'), { status: 404 });
    }
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1::uuid, $2::uuid, 'manager', 'closure.exception_approved', 'approval', $3::uuid, 'succeeded', $4::text, $5::jsonb)`,
      [
        managerActor.organizationId,
        managerActor.userId,
        row.id,
        `corr-exc-app-${randomBytes(4).toString('hex')}`,
        JSON.stringify({ complaint_id: row.complaint_id, decision_note: note.slice(0, 300) })
      ]
    );
    return { approvalId: row.id, status: 'approved' as const };
  });
}

export interface CloseComplaintResult {
  readonly closureSummaryId: string;
  readonly complaintId: string;
  readonly complaintStatus: ComplaintStatus;
  readonly complaintVersion: number;
  readonly verificationPathway: 'tenant_confirmed' | 'approved_manager_exception';
  readonly resolutionDurationMinutes: number;
  readonly slaMet: boolean | null;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

/**
 * Atomically closes a verified complaint and persists a non-financial case closure summary
 * (dates, actions timeline, evidence references), notification, audit event, and outbox event.
 * Rejects & audits any attempt at premature closure of unverified or disputed repairs.
 */
export async function closeVerifiedComplaint(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly complaintId: string;
    readonly expectedVersion: number;
    readonly summaryNote: string;
    readonly exceptionApprovalId?: string | null;
    readonly idempotencyKey?: string;
    readonly correlationId?: string;
  }
): Promise<CloseComplaintResult> {
  const corr = input.correlationId ?? `corr-close-${randomBytes(5).toString('hex')}`;
  try {
    return await executor.asActor(actor.userId, async (tx) => {
      const res = await tx.query<{
        closure_summary_id: string;
        complaint_id: string;
        complaint_status: ComplaintStatus;
        complaint_version: number;
        verification_pathway: 'tenant_confirmed' | 'approved_manager_exception';
        resolution_duration_minutes: number;
        sla_met: boolean | null;
        outbox_event_id: string;
        deduplicated: boolean;
      }>(
        `SELECT *
         FROM public.close_complaint_atomic(
           $1::uuid, $2::uuid, $3::uuid, $4::integer, $5::text, $6::uuid, $7::text, $8::text
         )`,
        [
          actor.organizationId,
          input.complaintId,
          actor.userId,
          input.expectedVersion,
          input.summaryNote,
          input.exceptionApprovalId ?? null,
          input.idempotencyKey ?? null,
          corr
        ]
      );
      const row = res.rows[0];
      if (!row) throw new Error('close_complaint_atomic returned no row.');
      return {
        closureSummaryId: row.closure_summary_id,
        complaintId: row.complaint_id,
        complaintStatus: row.complaint_status,
        complaintVersion: Number(row.complaint_version),
        verificationPathway: row.verification_pathway,
        resolutionDurationMinutes: Number(row.resolution_duration_minutes),
        slaMet: row.sla_met,
        outboxEventId: row.outbox_event_id,
        deduplicated: Boolean(row.deduplicated)
      };
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    // Permanently audit denied premature/unauthorized closure attempts outside the rolled-back tx
    if (/Premature closure blocked|Forbidden/i.test(msg)) {
      await executor.query(
        `INSERT INTO public.audit_events (
           organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
           outcome, correlation_id, metadata
         ) VALUES ($1::uuid, $2::uuid, $3::text, 'complaint.close_denied', 'complaint', $4::uuid, 'denied', $5::text, $6::jsonb)`,
        [
          actor.organizationId,
          actor.userId,
          actor.role === 'owner' ? 'manager' : actor.role,
          input.complaintId,
          corr,
          JSON.stringify({ reason: msg.slice(0, 500) })
        ]
      );
    }
    throw error;
  }
}

export interface ReopenDisputeResult {
  readonly feedbackId: string;
  readonly complaintId: string;
  readonly complaintStatus: ComplaintStatus;
  readonly complaintVersion: number;
  readonly escalationApprovalId: string;
  readonly disputeAttachmentId: string | null;
  readonly supersededClosureCount: number;
  readonly outboxEventId: string;
  readonly deduplicated: boolean;
}

export async function reopenOrDisputeComplaint(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly complaintId: string;
    readonly expectedVersion: number;
    readonly reason: string;
    readonly disputeEvidenceFile?: { readonly mimeType: string; readonly dataBase64: string } | null;
    readonly idempotencyKey?: string;
    readonly correlationId?: string;
  }
): Promise<ReopenDisputeResult> {
  let storagePath: string | null = null;
  let mimeType: string | null = null;
  let byteSize: number | null = null;
  let sha256Hex: string | null = null;

  if (input.disputeEvidenceFile) {
    const mime = input.disputeEvidenceFile.mimeType.trim().toLowerCase();
    const ext = ALLOWED_DISPUTE_MIMES.get(mime);
    if (!ext) {
      throw Object.assign(new Error('Unsupported dispute evidence MIME type.'), { status: 400 });
    }
    const buf = Buffer.from(input.disputeEvidenceFile.dataBase64, 'base64');
    if (buf.length === 0 || buf.length > MAX_DISPUTE_EVIDENCE_BYTES) {
      throw Object.assign(new Error('Dispute evidence must be non-empty and at most 5 MB.'), {
        status: 400
      });
    }
    mimeType = mime;
    byteSize = buf.length;
    sha256Hex = createHash('sha256').update(buf).digest('hex');
    storagePath = `${actor.organizationId}/${input.complaintId}/dispute-${sha256Hex.slice(0, 16)}-${Date.now()}.${ext}`;
  }

  const corr = input.correlationId ?? `corr-reopen-${randomBytes(5).toString('hex')}`;
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<{
      feedback_id: string;
      complaint_id: string;
      complaint_status: ComplaintStatus;
      complaint_version: number;
      escalation_approval_id: string;
      dispute_attachment_id: string | null;
      superseded_closure_count: number;
      outbox_event_id: string;
      deduplicated: boolean;
    }>(
      `SELECT *
       FROM public.reopen_or_dispute_case_atomic(
         $1::uuid, $2::uuid, $3::uuid, $4::integer, $5::text,
         $6::text, $7::text, $8::integer, $9::text, $10::text, $11::text
       )`,
      [
        actor.organizationId,
        input.complaintId,
        actor.userId,
        input.expectedVersion,
        input.reason,
        storagePath,
        mimeType,
        byteSize,
        sha256Hex,
        input.idempotencyKey ?? null,
        corr
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('reopen_or_dispute_case_atomic returned no row.');
    return {
      feedbackId: row.feedback_id,
      complaintId: row.complaint_id,
      complaintStatus: row.complaint_status,
      complaintVersion: Number(row.complaint_version),
      escalationApprovalId: row.escalation_approval_id,
      disputeAttachmentId: row.dispute_attachment_id,
      supersededClosureCount: Number(row.superseded_closure_count),
      outboxEventId: row.outbox_event_id,
      deduplicated: Boolean(row.deduplicated)
    };
  });
}

export async function getCaseClosureSummary(
  executor: PostgresExecutor,
  actor: ActorMembership,
  complaintId: string
): Promise<{
  readonly activeSummary: CaseClosureSummaryRow | null;
  readonly history: readonly CaseClosureSummaryRow[];
}> {
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<CaseClosureSummaryRow>(
      `SELECT *
       FROM public.case_closure_summaries
       WHERE organization_id = $1::uuid AND complaint_id = $2::uuid
       ORDER BY closed_at DESC`,
      [actor.organizationId, complaintId]
    );
    const activeSummary = res.rows.find((r) => r.superseded_at === null) ?? null;
    return { activeSummary, history: res.rows };
  });
}

export interface ManagerOperationalReport {
  readonly generatedAt: string;
  readonly organizationId: string;
  readonly financeScopeStatus: 'deferred_by_owner';
  readonly overview: OpsReportOverviewRow;
  readonly derivedMetrics: {
    readonly slaCompliancePct: number | null;
    readonly reopenRatePct: number;
  };
  readonly byCategory: readonly OpsReportCategoryRow[];
  readonly exceptions: readonly QueryResultRow[];
  readonly recentClosures: readonly CaseClosureSummaryRow[];
}

/**
 * Generates authoritative non-financial manager operational reports strictly from live
 * PostgreSQL queries under RLS (open cases, resolution time, SLA compliance, exceptions).
 * Excludes spend, invoice, payment, and accounting exports per owner directive.
 */
export async function getManagerOperationalReports(
  executor: PostgresExecutor,
  managerActor: ActorMembership
): Promise<ManagerOperationalReport> {
  assertManager(managerActor);

  return executor.asActor(managerActor.userId, async (tx) => {
    const [overviewRes, categoryRes, exceptionsRes, closuresRes] = await Promise.all([
      tx.query<OpsReportOverviewRow>(
        'SELECT * FROM public.v_ops_report_org_overview WHERE organization_id = $1::uuid',
        [managerActor.organizationId]
      ),
      tx.query<OpsReportCategoryRow>(
        'SELECT * FROM public.v_ops_report_by_category WHERE organization_id = $1::uuid ORDER BY total_cases DESC, category ASC',
        [managerActor.organizationId]
      ),
      tx.query(
        'SELECT * FROM public.v_manager_exception_queue WHERE organization_id = $1::uuid ORDER BY created_at DESC LIMIT 50',
        [managerActor.organizationId]
      ),
      tx.query<CaseClosureSummaryRow>(
        `SELECT *
         FROM public.case_closure_summaries
         WHERE organization_id = $1::uuid AND superseded_at IS NULL
         ORDER BY closed_at DESC
         LIMIT 25`,
        [managerActor.organizationId]
      )
    ]);

    const overview = overviewRes.rows[0];
    if (!overview) {
      throw Object.assign(new Error('Organization operational overview not found.'), { status: 404 });
    }

    const slaEvaluated = Number(overview.sla_met_closures) + Number(overview.sla_missed_closures);
    const slaCompliancePct =
      slaEvaluated > 0 ? Math.round((Number(overview.sla_met_closures) / slaEvaluated) * 1000) / 10 : null;
    const totalCases = Number(overview.total_cases);
    const reopenRatePct =
      totalCases > 0 ? Math.round((Number(overview.reopened_cases_count) / totalCases) * 1000) / 10 : 0;

    return {
      generatedAt: new Date().toISOString(),
      organizationId: managerActor.organizationId,
      financeScopeStatus: 'deferred_by_owner',
      overview,
      derivedMetrics: {
        slaCompliancePct,
        reopenRatePct
      },
      byCategory: categoryRes.rows,
      exceptions: exceptionsRes.rows,
      recentClosures: closuresRes.rows
    };
  });
}

function escapeCsvCell(value: unknown): string {
  const raw = String(value ?? '');
  if (/[",\r\n]/.test(raw)) return `"${raw.replace(/"/g, '""')}"`;
  return raw;
}

/**
 * Exports strictly non-financial operational KPIs by maintenance category as RFC 4180 CSV.
 */
export function formatOperationalReportCsv(report: ManagerOperationalReport): string {
  const header = [
    'category',
    'total_cases',
    'open_cases',
    'closed_cases',
    'escalated_cases',
    'avg_resolution_minutes',
    'sla_met_count',
    'sla_missed_count'
  ].join(',');

  const rows = report.byCategory.map((row) =>
    [
      row.category,
      row.total_cases,
      row.open_cases,
      row.closed_cases,
      row.escalated_cases,
      row.avg_resolution_minutes,
      row.sla_met_count,
      row.sla_missed_count
    ]
      .map(escapeCsvCell)
      .join(',')
  );

  return [header, ...rows].join('\n');
}
