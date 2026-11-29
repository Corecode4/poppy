import { createHash } from 'node:crypto';
import type { VoiceGatewayOptions } from '../audio-gateway/server.ts';
import type { PostgresExecutor } from '../db/types.ts';
import type { PlatformFoundation } from '../adapters/registry.ts';
import { resolveActorMembership } from '../db/queries.ts';
import { completeMissingIntakeFacts, submitStructuredIntake } from '../intake/service.ts';
import { runMasterAgent } from '../agent/master-agent.ts';

export function createVoiceTurnHandler(pg: PostgresExecutor, foundation: PlatformFoundation): NonNullable<VoiceGatewayOptions['onTurnTranscript']> {
  return async ({ session, text, language, turnId }) => {
    const actor = await resolveActorMembership(pg, session.userId, session.organizationId);
    if (!actor || session.calleeType !== 'ai_agent' || foundation.killSwitches.getState().voice) throw new Error('Voice session unavailable.');
    const call = await pg.asActor(actor.userId, async tx => (await tx.query<{ complaint_id: string | null }>(
      `SELECT complaint_id FROM public.call_sessions WHERE id=$1 AND organization_id=$2 AND caller_user_id=$3
       AND callee_type='ai_agent' AND status IN ('connecting','active','ringing')`, [session.sessionId, actor.organizationId, actor.userId])).rows[0]);
    if (!call) throw new Error('This call has ended.');
    const key = 'voice:' + session.sessionId + ':' + createHash('sha256').update(turnId).digest('hex').slice(0, 32);
    const provider = foundation.adapters.gemini;
    if (provider.getHealth().status === 'live' && !foundation.killSwitches.getState().ai) {
      // A call and a conversation have separate database records. Reuse the call ID
      // as the stable conversation ID so later turns and concurrent retries share it.
      await pg.asActor(actor.userId, async tx => {
        await tx.query(
          `INSERT INTO public.conversations (id, organization_id, complaint_id, participant_user_id, channel, language)
           VALUES ($1, $2, $3, $4, 'in_app_voice', $5) ON CONFLICT (id) DO NOTHING`,
          [session.sessionId, actor.organizationId, call.complaint_id, actor.userId, language]
        );
      });
      const result = await runMasterAgent({ executor: pg, foundation, modelClient: provider.createModelClient(), actorUserId: actor.userId,
        organizationId: actor.organizationId, userMessage: text, language, complaintId: call.complaint_id,
        conversationId: session.sessionId, idempotencyKey: key });
      const created = result.toolOutcomes.find(t => t.toolName === 'create_complaint' && t.status === 'succeeded');
      const verified = result.toolOutcomes.find(t => t.toolName === 'verify_completion' && t.status === 'succeeded');
      const linkedComplaintId = created?.entityIds[0] ?? verified?.entityIds[0] ?? call.complaint_id ?? null;
      const linkedReferenceCode = created?.referenceCodes[0] ?? verified?.referenceCodes[0] ?? null;
      if (created?.entityIds[0] && !call.complaint_id) {
        await pg.query('UPDATE public.call_sessions SET complaint_id=$1,updated_at=now() WHERE id=$2 AND organization_id=$3 AND caller_user_id=$4 AND complaint_id IS NULL',
          [created.entityIds[0], session.sessionId, actor.organizationId, actor.userId]);
      }
      return { replyText: result.reply, complaintId: linkedComplaintId, referenceCode: linkedReferenceCode, escalated: result.escalated };
    }
    if (actor.role !== 'tenant') return { replyText: language === 'de' ? 'Öffnen Sie Ihre zugewiesenen Aufgaben im Portal, um den Fortschritt zu melden.' : 'Open your assigned tasks in the portal to record progress.' };
    const complaint = call.complaint_id && await pg.asActor(actor.userId, async tx => (await tx.query<{
      version: number; status: string; reference_code: string; missing_fields: string[];
    }>(`SELECT c.version,c.status,c.reference_code,(SELECT d.missing_fields FROM public.policy_decisions d WHERE d.complaint_id=c.id ORDER BY d.created_at DESC LIMIT 1) AS missing_fields
       FROM public.complaints c WHERE c.id=$1 AND c.organization_id=$2 AND c.tenant_user_id=$3`, [call.complaint_id,actor.organizationId,actor.userId])).rows[0]);
    const fields: Record<string,string> = { onset:'onsetDescription', location:'locationInUnit', access_preferences:'accessPreferences', symptoms:'additionalSymptoms' };
    if (call.complaint_id && !complaint) throw new Error('Case unavailable.');
    if (complaint && (complaint.status !== 'intake' || !complaint.missing_fields?.length)) {
      return { replyText: (language === 'de' ? 'Vorgang ' : 'Case ') + complaint.reference_code + ' · ' + complaint.status };
    }
    const result = complaint && call.complaint_id
      ? await completeMissingIntakeFacts(pg, actor, { complaintId:call.complaint_id, expectedVersion:complaint.version,
          [fields[complaint.missing_fields[0]!] || 'additionalSymptoms']:text, idempotencyKey:key })
      : await submitStructuredIntake(pg, actor, { channel:'in_app_voice', language, symptoms:text, idempotencyKey:key });
    if (result.complaintId && !call.complaint_id) {
      await pg.query('UPDATE public.call_sessions SET complaint_id=$1,updated_at=now() WHERE id=$2 AND organization_id=$3 AND caller_user_id=$4 AND complaint_id IS NULL',
        [result.complaintId,session.sessionId,actor.organizationId,actor.userId]);
    }
    return { replyText: [result.approvedSafetyMessage, result.userMessage].filter(Boolean).join(' '),
      complaintId:result.complaintId, referenceCode:result.referenceCode, escalated:result.status === 'escalated' };
  };
}
