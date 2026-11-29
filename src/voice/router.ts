import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { resolveActorMembership } from '../db/queries.ts';
import type { PostgresExecutor } from '../db/types.ts';
import { signVoiceGatewayTicket } from '../audio-gateway/session-token.ts';
import { listOrganizationDirectory } from './directory.ts';
import {
  createVoiceCallSession,
  linkTranscriptSegmentToComplaint,
  restoreCallSessionsForActor,
  setCallRecordingOptIn,
  transitionVoiceCallSession
} from './call-sessions.ts';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    handle: string;
  };
}

const CreateSessionSchema = z
  .object({
    organizationId: z.string().uuid(),
    targetUsername: z.string().trim().min(3).max(25),
    language: z.enum(['de', 'en']).default('de'),
    complaintId: z.string().uuid().optional().nullable(),
    workOrderId: z.string().uuid().optional().nullable(),
    aiDisclosureAcknowledged: z.boolean().default(true)
  })
  .strict();

const TransitionSchema = z
  .object({
    organizationId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    toStatus: z.enum(['ringing', 'active', 'completed', 'missed', 'declined', 'failed', 'cancelled']),
    reason: z.string().trim().min(2).max(500),
    gradiumCreditsDelta: z.number().int().min(0).max(100_000).optional(),
    idempotencyKey: z.string().trim().min(6).max(120)
  })
  .strict();

const RecordingOptInSchema = z
  .object({
    organizationId: z.string().uuid(),
    enabled: z.boolean()
  })
  .strict();

const LinkTranscriptSchema = z
  .object({
    organizationId: z.string().uuid(),
    complaintId: z.string().uuid(),
    transcriptSegment: z.string().trim().min(1).max(2000),
    turnId: z.string().trim().min(3).max(120),
    estimatedCreditsDelta: z.number().int().min(0).max(100_000).optional()
  })
  .strict();

export function createVoiceRouter(deps: {
  readonly requireUser: (req: Request, res: Response, next: NextFunction) => void;
  readonly getExecutor: () => Promise<{ readonly executor: PostgresExecutor; readonly release: () => Promise<void> } | null>;
  readonly getGatewaySigningSecret: () => string | null;
  readonly getGatewayUrl: () => string | null;
  readonly runtimeSecrets?: readonly string[];
}): Router {
  const router = Router();
  router.use(deps.requireUser);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/directory', async (req: AuthenticatedRequest, res, next) => {
    try {
      const organizationId = String(req.query.organizationId || '').trim();
      if (!z.string().uuid().safeParse(organizationId).success) {
        return res.status(400).json({ error: 'Valid organizationId query parameter is required.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Voice directory requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const entries = await listOrganizationDirectory(handle.executor, actor);
        return res.json({ organizationId, entries });
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/sessions', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = CreateSessionSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid voice call session payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Voice sessions require Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });

        const created = await createVoiceCallSession(handle.executor, actor, {
          targetUsername: parsed.data.targetUsername,
          language: parsed.data.language,
          complaintId: parsed.data.complaintId ?? null,
          workOrderId: parsed.data.workOrderId ?? null,
          aiDisclosureAcknowledged: parsed.data.aiDisclosureAcknowledged
        });
        if (!created.ok) {
          const status =
            created.reasonCode === 'CALLEE_BUSY'
              ? 409
              : created.reasonCode === 'INVALID_USERNAME'
                ? 400
                : 403;
          return res.status(status).json({ error: created.error, reasonCode: created.reasonCode });
        }

        const signingSecret = deps.getGatewaySigningSecret();
        const gatewayUrl = deps.getGatewayUrl();
        const gatewayTicket =
          signingSecret && signingSecret.length >= 16
            ? signVoiceGatewayTicket(
                {
                  sessionId: created.session.id,
                  organizationId: actor.organizationId,
                  userId: actor.userId,
                  username: req.user!.handle,
                  role: actor.role,
                  calleeType: created.session.callee_type,
                  calleeUserId: created.session.callee_user_id,
                  language: created.session.language
                },
                signingSecret
              )
            : null;

        return res.status(201).json({
          session: created.session,
          aiDisclosure: created.aiDisclosure,
          gateway: gatewayTicket
            ? {
                url: gatewayUrl,
                ticket: gatewayTicket.ticket,
                expiresAt: gatewayTicket.expiresAt
              }
            : null
        });
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.get('/sessions/active', async (req: AuthenticatedRequest, res, next) => {
    try {
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Voice sessions require Postgres DATABASE_URL configuration.' });
      }
      try {
        const sessions = await restoreCallSessionsForActor(handle.executor, req.user!.id);
        return res.json({ sessions });
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.get('/sessions/:id', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      if (!z.string().uuid().safeParse(id).success) {
        return res.status(400).json({ error: 'Invalid call session ID.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Voice sessions require Postgres DATABASE_URL configuration.' });
      }
      try {
        const sessions = await restoreCallSessionsForActor(handle.executor, req.user!.id, id);
        if (!sessions[0]) return res.status(404).json({ error: 'Call session not found.' });
        return res.json({ session: sessions[0] });
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/sessions/:id/transition', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      const parsed = TransitionSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(id).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid call transition payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Voice sessions require Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await transitionVoiceCallSession(handle.executor, actor, {
          callSessionId: id,
          expectedVersion: parsed.data.expectedVersion,
          toStatus: parsed.data.toStatus,
          reason: parsed.data.reason,
          gradiumCreditsDelta: parsed.data.gradiumCreditsDelta,
          idempotencyKey: parsed.data.idempotencyKey,
          correlationId: `call-tx-${randomUUID()}`
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.patch('/sessions/:id/recording-opt-in', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      const parsed = RecordingOptInSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(id).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid recording opt-in payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Voice sessions require Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const session = await setCallRecordingOptIn(
          handle.executor,
          actor,
          id,
          parsed.data.enabled,
          `call-rec-${randomUUID()}`
        );
        return res.json({ session });
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/sessions/:id/transcript-link', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      const parsed = LinkTranscriptSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(id).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid transcript link payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Voice sessions require Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await linkTranscriptSegmentToComplaint(handle.executor, actor, {
          callSessionId: id,
          complaintId: parsed.data.complaintId,
          transcriptSegment: parsed.data.transcriptSegment,
          turnId: parsed.data.turnId,
          estimatedCreditsDelta: parsed.data.estimatedCreditsDelta,
          correlationId: `call-link-${randomUUID()}`,
          runtimeSecrets: deps.runtimeSecrets
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
