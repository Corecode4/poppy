import { randomBytes } from 'node:crypto';
import type { ActorMembership, PostgresExecutor, QueryResultRow } from '../db/types.ts';

export interface PrivacyRequestRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly target_user_id: string;
  readonly requested_by_user_id: string;
  readonly request_type: 'access_export' | 'erasure_anonymization' | 'retention_purge';
  readonly status: 'pending' | 'completed' | 'rejected';
  readonly legal_basis_note: string;
  readonly summary: Record<string, unknown>;
  readonly correlation_id: string;
  readonly created_at: string;
  readonly completed_at: string;
}

export interface DsarExportResult {
  readonly privacyRequestId: string;
  readonly exportedAt: string;
  readonly payload: Record<string, unknown>;
}

export interface DsarErasureResult {
  readonly privacyRequestId: string;
  readonly redactedMessages: number;
  readonly redactedCalls: number;
  readonly redactedFeedback: number;
  readonly deletedNotifications: number;
  readonly profileAnonymized: boolean;
}

export interface OperationalRetentionPurgeResult {
  readonly redactedMessages: number;
  readonly redactedCallTranscripts: number;
  readonly clearedCallAudio: number;
  readonly expiredInvites: number;
}

export async function exportPersonalDataDsar(
  executor: PostgresExecutor,
  actor: ActorMembership,
  options: {
    readonly targetUserId?: string;
    readonly correlationId?: string;
  } = {}
): Promise<DsarExportResult> {
  const targetUserId = options.targetUserId ?? actor.userId;
  const corr = options.correlationId ?? `corr-dsar-exp-${randomBytes(4).toString('hex')}`;

  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<{
      privacy_request_id: string;
      exported_at: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT privacy_request_id, exported_at, payload
       FROM public.export_user_personal_data_atomic($1::uuid, $2::uuid, $3::uuid, $4::text)`,
      [actor.organizationId, targetUserId, actor.userId, corr]
    );
    const row = res.rows[0];
    if (!row) throw new Error('export_user_personal_data_atomic returned no row.');
    return {
      privacyRequestId: row.privacy_request_id,
      exportedAt: row.exported_at,
      payload: row.payload
    };
  });
}

export async function anonymizePersonalDataDsar(
  executor: PostgresExecutor,
  actor: ActorMembership,
  options: {
    readonly targetUserId?: string;
    readonly reason?: string;
    readonly correlationId?: string;
  } = {}
): Promise<DsarErasureResult> {
  const targetUserId = options.targetUserId ?? actor.userId;
  const corr = options.correlationId ?? `corr-dsar-era-${randomBytes(4).toString('hex')}`;

  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<{
      privacy_request_id: string;
      redacted_messages: number;
      redacted_calls: number;
      redacted_feedback: number;
      deleted_notifications: number;
      profile_anonymized: boolean;
    }>(
      `SELECT *
       FROM public.anonymize_user_personal_data_atomic($1::uuid, $2::uuid, $3::uuid, $4::text, $5::text)`,
      [
        actor.organizationId,
        targetUserId,
        actor.userId,
        options.reason ?? 'GDPR Art. 17 erasure request',
        corr
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('anonymize_user_personal_data_atomic returned no row.');
    return {
      privacyRequestId: row.privacy_request_id,
      redactedMessages: Number(row.redacted_messages),
      redactedCalls: Number(row.redacted_calls),
      redactedFeedback: Number(row.redacted_feedback),
      deletedNotifications: Number(row.deleted_notifications),
      profileAnonymized: Boolean(row.profile_anonymized)
    };
  });
}

export async function runOperationalRetentionPurge(
  executor: PostgresExecutor,
  managerActor: ActorMembership
): Promise<OperationalRetentionPurgeResult> {
  if (managerActor.role !== 'manager' && managerActor.role !== 'owner') {
    throw Object.assign(new Error('Forbidden: manager membership required for retention purge.'), {
      status: 403
    });
  }
  return executor.asActor(managerActor.userId, async (tx) => {
    const res = await tx.query<{
      redacted_messages: number;
      redacted_call_transcripts: number;
      cleared_call_audio: number;
      expired_invites: number;
    }>('SELECT * FROM public.purge_expired_operational_data($1::uuid)',[managerActor.organizationId]);
    const row = res.rows[0];
    return {
      redactedMessages: Number(row?.redacted_messages ?? 0),
      redactedCallTranscripts: Number(row?.redacted_call_transcripts ?? 0),
      clearedCallAudio: Number(row?.cleared_call_audio ?? 0),
      expiredInvites: Number(row?.expired_invites ?? 0)
    };
  });
}

export async function listPrivacyRequests(
  executor: PostgresExecutor,
  actor: ActorMembership
): Promise<readonly PrivacyRequestRow[]> {
  return executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<PrivacyRequestRow>(
      `SELECT *
       FROM public.privacy_requests
       WHERE organization_id = $1::uuid
       ORDER BY created_at DESC
       LIMIT 100`,
      [actor.organizationId]
    );
    return res.rows;
  });
}
