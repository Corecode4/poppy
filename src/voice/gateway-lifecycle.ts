import type { VoiceGatewayOptions } from '../audio-gateway/server.ts';
import type { VoiceGatewaySessionClaims } from '../audio-gateway/session-token.ts';
import type { PostgresExecutor } from '../db/types.ts';
import { resolveActorMembership } from '../db/queries.ts';
import { restoreCallSessionsForActor, setCallRecordingOptIn, transitionVoiceCallSession } from './call-sessions.ts';

export function createGatewayLifecycle(db: PostgresExecutor): Pick<VoiceGatewayOptions,
  'onSessionOpened' | 'onSessionClosed' | 'onRecordingOptInChanged'> {
  async function context(claims: VoiceGatewaySessionClaims) {
    const actor = await resolveActorMembership(db, claims.userId, claims.organizationId);
    const [session] = await restoreCallSessionsForActor(db, claims.userId, claims.sessionId);
    if (!actor || !session || session.organization_id !== claims.organizationId ||
        session.caller_user_id !== claims.userId || session.callee_type !== 'ai_agent') {
      throw new Error('Voice session unavailable.');
    }
    return { actor, session };
  }
  return {
    async onSessionOpened(claims) {
      const { actor, session } = await context(claims);
      if (session.status !== 'connecting') throw new Error('This call is already connected or ended.');
      const result = await transitionVoiceCallSession(db, actor, {
        callSessionId: session.id, expectedVersion: session.version, toStatus: 'active',
        reason: 'Voice gateway connected', correlationId: session.id, idempotencyKey: session.id + ':connected'
      });
      if (result.deduplicated) throw new Error('This call is already connected.');
    },
    async onRecordingOptInChanged(claims, enabled) {
      const { actor, session } = await context(claims);
      if (session.status !== 'active') throw new Error('This call has ended.');
      await setCallRecordingOptIn(db, actor, session.id, enabled, session.id);
    },
    async onSessionClosed(claims, metrics) {
      const { actor, session } = await context(claims);
      if (session.status !== 'active') return;
      await transitionVoiceCallSession(db, actor, {
        callSessionId: session.id, expectedVersion: session.version,
        toStatus: metrics.endedByUser ? 'completed' : 'failed',
        reason: metrics.endedByUser ? 'Caller ended the session' : 'Voice connection lost',
        gradiumCreditsDelta: metrics.totalEstimatedCredits, correlationId: session.id,
        idempotencyKey: session.id + ':disconnected'
      });
    }
  };
}
