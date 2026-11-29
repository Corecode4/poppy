import { randomUUID } from 'node:crypto';
import type { ActorMembership, PostgresExecutor, QueryResultRow, SupportedLanguage } from '../db/types.ts';
import { redactSecrets } from '../agent/security.ts';
import { authorizeCallTarget } from './directory.ts';

export type VoiceCallStatus =
  | 'connecting'
  | 'ringing'
  | 'active'
  | 'completed'
  | 'missed'
  | 'declined'
  | 'failed'
  | 'cancelled';

export interface CallSessionRow extends QueryResultRow {
  readonly id: string;
  readonly organization_id: string;
  readonly complaint_id: string | null;
  readonly work_order_id: string | null;
  readonly caller_user_id: string;
  readonly callee_user_id: string | null;
  readonly callee_type: 'ai_agent' | 'platform_user';
  readonly language: SupportedLanguage;
  readonly status: VoiceCallStatus;
  readonly ai_disclosure_shown_at: string | null;
  readonly recording_opt_in: boolean;
  readonly transcript_summary: string | null;
  readonly transcript_retention_expires_at: string;
  readonly audio_storage_path: string | null;
  readonly audio_retention_expires_at: string | null;
  readonly gradium_credits_estimated: number;
  readonly version: number;
  readonly started_at: string;
  readonly ended_at: string | null;
  readonly updated_at: string;
}

const ALLOWED_TRANSITIONS: Readonly<Record<VoiceCallStatus, readonly VoiceCallStatus[]>> = {
  connecting: ['ringing', 'active', 'failed', 'cancelled'],
  ringing: ['active', 'missed', 'declined', 'failed', 'cancelled'],
  active: ['completed', 'failed', 'cancelled'],
  completed: [],
  missed: [],
  declined: [],
  failed: [],
  cancelled: []
};

export const AI_DISCLOSURE_TEXT: Readonly<Record<SupportedLanguage, string>> = {
  de: 'KI-Hinweis: Sie sprechen mit Poppy, einem automatisierten KI-Assistenten Ihrer Hausverwaltung. Es findet standardmäßig keine Tonaufnahme statt.',
  en: 'AI Disclosure: You are speaking with Poppy, an automated AI assistant for your property team. Audio recording is OFF by default unless you separately opt in.'
};

export async function createVoiceCallSession(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly targetUsername: string;
    readonly language: SupportedLanguage;
    readonly complaintId?: string | null;
    readonly workOrderId?: string | null;
    readonly aiDisclosureAcknowledged?: boolean;
    readonly correlationId?: string;
  }
): Promise<
  | { readonly ok: true; readonly session: CallSessionRow; readonly aiDisclosure: string }
  | { readonly ok: false; readonly reasonCode: string; readonly error: string }
> {
  const correlationId = input.correlationId ?? `call-${randomUUID()}`;
  const target = await authorizeCallTarget(executor, actor, input.targetUsername);
  if (!target.allowed) {
    await executor.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type,
         outcome, correlation_id, metadata
       ) VALUES ($1, $2, $3, 'voice.call.dial_denied', 'call_session', 'denied', $4, $5::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        actor.role === 'owner' ? 'manager' : actor.role,
        correlationId,
        JSON.stringify({ targetUsername: target.calleeUsername, reasonCode: target.reasonCode })
      ]
    );
    return { ok: false, reasonCode: target.reasonCode, error: target.reason };
  }

  // Verify complaint belongs to actor's RLS scope if linked upfront
  if (input.complaintId) {
    const visible = await executor.asActor(actor.userId, async (tx) => {
      const res = await tx.query('SELECT id FROM public.complaints WHERE id = $1', [input.complaintId]);
      return Boolean(res.rows[0]);
    });
    if (!visible) {
      return {
        ok: false,
        reasonCode: 'COMPLAINT_NOT_FOUND_OR_UNAUTHORIZED',
        error: 'Linked complaint was not found in your authorized scope.'
      };
    }
  }

  const initialStatus: VoiceCallStatus =
    target.calleeType === 'ai_agent' ? 'connecting' : 'ringing';
  const disclosureTimestamp =
    target.calleeType === 'ai_agent' && input.aiDisclosureAcknowledged !== false
      ? new Date().toISOString()
      : null;

  const session = await executor.transaction(async (tx) => {
    const inserted = await tx.query<CallSessionRow>(
      `INSERT INTO public.call_sessions (
         organization_id, complaint_id, work_order_id, caller_user_id, callee_user_id,
         callee_type, language, status, ai_disclosure_shown_at, recording_opt_in
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::timestamptz, false)
       RETURNING *`,
      [
        actor.organizationId,
        input.complaintId ?? null,
        input.workOrderId ?? null,
        actor.userId,
        target.calleeUserId,
        target.calleeType,
        input.language,
        initialStatus,
        disclosureTimestamp
      ]
    );
    const created = inserted.rows[0]!;

    await tx.query(
      `INSERT INTO public.status_events (
         organization_id, entity_type, entity_id, from_status, to_status,
         actor_user_id, actor_type, reason, correlation_id, idempotency_key
       ) VALUES ($1, 'call_session', $2, NULL, $3, $4, $5, $6, $7, $8)`,
      [
        actor.organizationId,
        created.id,
        initialStatus,
        actor.userId,
        actor.role === 'owner' ? 'manager' : actor.role,
        `In-app username call initiated to @${target.calleeUsername}`,
        correlationId,
        `call:create:${created.id}`
      ]
    );

    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1, $2, $3, 'voice.call.created', 'call_session', $4, 'succeeded', $5, $6::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        actor.role === 'owner' ? 'manager' : actor.role,
        created.id,
        correlationId,
        JSON.stringify({
          calleeType: target.calleeType,
          calleeUsername: target.calleeUsername,
          language: input.language,
          recordingOptIn: false
        })
      ]
    );

    return created;
  });

  return {
    ok: true,
    session,
    aiDisclosure: AI_DISCLOSURE_TEXT[input.language]
  };
}

export async function transitionVoiceCallSession(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly callSessionId: string;
    readonly expectedVersion: number;
    readonly toStatus: VoiceCallStatus;
    readonly reason: string;
    readonly gradiumCreditsDelta?: number;
    readonly idempotencyKey: string;
    readonly correlationId: string;
  }
): Promise<{ readonly session: CallSessionRow; readonly deduplicated: boolean }> {
  // Check RLS visibility first so cross-org / unauthorized users cannot transition someone else's call.
  const current = await executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<CallSessionRow>('SELECT * FROM public.call_sessions WHERE id = $1', [
      input.callSessionId
    ]);
    return res.rows[0] ?? null;
  });
  if (!current) {
    throw new Error('Call session not found in authorized scope.');
  }

  // Idempotency check
  const prior = await executor.query<{ id: string }>(
    `SELECT id FROM public.status_events
     WHERE organization_id = $1 AND idempotency_key = $2`,
    [actor.organizationId, `call:tx:${input.idempotencyKey}`]
  );
  if (prior.rows[0]) {
    return { session: current, deduplicated: true };
  }

  if (Number(current.version) !== input.expectedVersion) {
    throw new Error(
      `Optimistic concurrency conflict on call_session: expected v${input.expectedVersion}, found v${current.version}.`
    );
  }

  const allowedNext = ALLOWED_TRANSITIONS[current.status];
  if (!allowedNext.includes(input.toStatus)) {
    throw new Error(`Invalid call state transition: ${current.status} -> ${input.toStatus}.`);
  }

  const isTerminal = ['completed', 'missed', 'declined', 'failed', 'cancelled'].includes(
    input.toStatus
  );
  const creditsDelta = Math.max(0, Math.round(input.gradiumCreditsDelta ?? 0));

  const updated = await executor.transaction(async (tx) => {
    const res = await tx.query<CallSessionRow>(
      `UPDATE public.call_sessions
       SET status = $1,
           gradium_credits_estimated = gradium_credits_estimated + $2,
           ended_at = CASE WHEN $3::boolean THEN COALESCE(ended_at, now()) ELSE ended_at END,
           version = version + 1,
           updated_at = now()
       WHERE id = $4 AND organization_id = $5 AND version = $6
       RETURNING *`,
      [
        input.toStatus,
        creditsDelta,
        isTerminal,
        input.callSessionId,
        actor.organizationId,
        input.expectedVersion
      ]
    );
    const row = res.rows[0];
    if (!row) throw new Error('Concurrent call session modification detected.');

    await tx.query(
      `INSERT INTO public.status_events (
         organization_id, entity_type, entity_id, from_status, to_status,
         actor_user_id, actor_type, reason, correlation_id, idempotency_key
       ) VALUES ($1, 'call_session', $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        actor.organizationId,
        row.id,
        current.status,
        input.toStatus,
        actor.userId,
        actor.role === 'owner' ? 'manager' : actor.role,
        input.reason,
        input.correlationId,
        `call:tx:${input.idempotencyKey}`
      ]
    );

    return row;
  });

  return { session: updated, deduplicated: false };
}

/**
 * Separate explicit recording opt-in — never enabled automatically during normal voice use.
 */
export async function setCallRecordingOptIn(
  executor: PostgresExecutor,
  actor: ActorMembership,
  callSessionId: string,
  optIn: boolean,
  correlationId: string
): Promise<CallSessionRow> {
  const existing = await executor.asActor(actor.userId, async (tx) => {
    const res = await tx.query<CallSessionRow>('SELECT * FROM public.call_sessions WHERE id = $1', [
      callSessionId
    ]);
    return res.rows[0] ?? null;
  });
  if (!existing) throw new Error('Call session not found in authorized scope.');

  const updated = await executor.transaction(async (tx) => {
    const res = await tx.query<CallSessionRow>(
      `UPDATE public.call_sessions
       SET recording_opt_in = $1,
           audio_storage_path = CASE WHEN $1 THEN audio_storage_path ELSE NULL END,
           audio_retention_expires_at = CASE WHEN $1 THEN now() + interval '7 days' ELSE NULL END,
           version = version + 1,
           updated_at = now()
       WHERE id = $2 AND organization_id = $3
       RETURNING *`,
      [optIn, callSessionId, actor.organizationId]
    );
    await tx.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, correlation_id, metadata
       ) VALUES ($1, $2, $3, 'voice.recording_opt_in', 'call_session', $4, 'succeeded', $5, $6::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        actor.role === 'owner' ? 'manager' : actor.role,
        callSessionId,
        correlationId,
        JSON.stringify({ recordingOptIn: optIn })
      ]
    );
    return res.rows[0]!;
  });

  return updated;
}

/**
 * Links an authorized, minimized transcript segment to a verified complaint ID with idempotency
 * so interrupted speech or retries never duplicate records.
 */
export async function linkTranscriptSegmentToComplaint(
  executor: PostgresExecutor,
  actor: ActorMembership,
  input: {
    readonly callSessionId: string;
    readonly complaintId: string;
    readonly transcriptSegment: string;
    readonly turnId: string;
    readonly estimatedCreditsDelta?: number;
    readonly correlationId: string;
    readonly runtimeSecrets?: readonly string[];
  }
): Promise<{ readonly linked: boolean; readonly deduplicated: boolean; readonly session: CallSessionRow }> {
  const verified = await executor.asActor(actor.userId, async (tx) => {
    const callRes = await tx.query<CallSessionRow>('SELECT * FROM public.call_sessions WHERE id = $1', [
      input.callSessionId
    ]);
    const cmpRes = await tx.query<{ id: string }>('SELECT id FROM public.complaints WHERE id = $1', [
      input.complaintId
    ]);
    return { call: callRes.rows[0] ?? null, complaintExists: Boolean(cmpRes.rows[0]) };
  });

  if (!verified.call || !verified.complaintExists) {
    throw new Error('Call session or complaint not found in caller authorized scope.');
  }

  const idemKey = `call:transcript:${input.callSessionId}:${input.turnId}`;
  const prior = await executor.query<{ id: string }>(
    'SELECT id FROM public.status_events WHERE organization_id = $1 AND idempotency_key = $2',
    [actor.organizationId, idemKey]
  );
  if (prior.rows[0]) {
    return { linked: true, deduplicated: true, session: verified.call };
  }

  const cleaned = redactSecrets(input.transcriptSegment.trim(), input.runtimeSecrets ?? []).slice(0, 600);
  const nextSummary = [verified.call.transcript_summary, cleaned]
    .filter(Boolean)
    .join(' | ')
    .slice(-2000);
  const creditsDelta = Math.max(0, Math.round(input.estimatedCreditsDelta ?? 0));

  const updated = await executor.transaction(async (tx) => {
    const res = await tx.query<CallSessionRow>(
      `UPDATE public.call_sessions
       SET complaint_id = $1,
           transcript_summary = $2,
           gradium_credits_estimated = gradium_credits_estimated + $3,
           version = version + 1,
           updated_at = now()
       WHERE id = $4 AND organization_id = $5
       RETURNING *`,
      [input.complaintId, nextSummary, creditsDelta, input.callSessionId, actor.organizationId]
    );

    await tx.query(
      `INSERT INTO public.status_events (
         organization_id, entity_type, entity_id, from_status, to_status,
         actor_user_id, actor_type, reason, correlation_id, idempotency_key
       ) VALUES ($1, 'call_session', $2, $3, $3, $4, $5, $6, $7, $8)`,
      [
        actor.organizationId,
        input.callSessionId,
        verified.call!.status,
        actor.userId,
        actor.role === 'owner' ? 'manager' : actor.role,
        `Linked authorized transcript turn ${input.turnId} to complaint ${input.complaintId}`,
        input.correlationId,
        idemKey
      ]
    );

    return res.rows[0]!;
  });

  return { linked: true, deduplicated: false, session: updated };
}

/**
 * Restores committed call sessions for an actor after browser refresh or reconnect.
 */
export async function restoreCallSessionsForActor(
  executor: PostgresExecutor,
  actorUserId: string,
  callSessionId?: string
): Promise<readonly CallSessionRow[]> {
  return executor.asActor(actorUserId, async (tx) => {
    if (callSessionId) {
      const res = await tx.query<CallSessionRow>(
        'SELECT * FROM public.call_sessions WHERE id = $1',
        [callSessionId]
      );
      return res.rows;
    }
    const res = await tx.query<CallSessionRow>(
      `SELECT * FROM public.call_sessions
       WHERE status IN ('connecting', 'ringing', 'active')
       ORDER BY started_at DESC
       LIMIT 10`
    );
    return res.rows;
  });
}
