import { randomBytes } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { serve } from 'inngest/express';
import { z } from 'zod';
import type { PlatformFoundation } from '../adapters/registry.ts';
import { resolveActorMembership } from '../db/queries.ts';
import type { PostgresExecutor } from '../db/types.ts';
import { selectEligibleContractorsForComplaint } from './contractor-selector.ts';
import { createPoppyInngestClient } from './inngest-client.ts';
import { createPoppyInngestFunctions } from './inngest-workflows.ts';
import { reconcileOutboxToInngest } from './outbox-dispatcher.ts';
import {
  advanceWorkOrderExecution,
  listContractorJobInbox,
  listManagerExceptionQueue,
  manageAppointment,
  replayDeadLetterWorkflow,
  respondToWorkOrderOffer
} from './service.ts';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    handle: string;
  };
}

const OfferRespondSchema = z
  .object({
    organizationId: z.string().uuid(),
    decision: z.enum(['accept', 'decline']),
    expectedWorkOrderVersion: z.number().int().min(1),
    availabilitySlotId: z.string().uuid().optional().nullable(),
    declineReason: z.string().trim().max(500).optional().nullable(),
    idempotencyKey: z.string().trim().min(6).max(120).optional()
  })
  .strict();

const AppointmentRespondSchema = z
  .object({
    organizationId: z.string().uuid(),
    action: z.enum(['confirm', 'reschedule', 'cancel', 'no_show']),
    expectedAppointmentVersion: z.number().int().min(1),
    newAvailabilitySlotId: z.string().uuid().optional().nullable(),
    reason: z.string().trim().max(500).optional().nullable(),
    idempotencyKey: z.string().trim().min(6).max(120).optional()
  })
  .strict();

const ExecutionAdvanceSchema = z
  .object({
    organizationId: z.string().uuid(),
    action: z.enum(['start_work', 'submit_completion', 'mark_resolved']),
    expectedWorkOrderVersion: z.number().int().min(1),
    summary: z.string().trim().max(2000).optional().nullable(),
    evidenceFile: z
      .object({
        mimeType: z.string(),
        dataBase64: z.string().min(4)
      })
      .optional()
      .nullable(),
    idempotencyKey: z.string().trim().min(6).max(120).optional()
  })
  .strict();

const OrgBodySchema = z.object({ organizationId: z.string().uuid() }).strict();

/**
 * Creates the official Inngest Express serve middleware (`/api/inngest`) with request signing
 * enforcement when INNGEST_SIGNING_KEY is configured.
 */
export function createPoppyInngestServeMiddleware(deps: {
  readonly foundation: PlatformFoundation;
  readonly rawEnv?: Readonly<Record<string, string | undefined>>;
  readonly dispatchPhones?: (executor: PostgresExecutor) => Promise<void>;
  readonly getExecutor: () => Promise<{ readonly executor: PostgresExecutor; readonly release: () => Promise<void> } | null>;
}) {
  const { client } = createPoppyInngestClient(
    deps.foundation.config,
    deps.rawEnv ?? process.env
  );
  const functions = createPoppyInngestFunctions({
    inngestClient: client,
    foundation: deps.foundation,
    getExecutor: deps.getExecutor,
    reconcileOutbox: async (executor, workerId, limit) => {
      const report = await reconcileOutboxToInngest(executor, deps.foundation.adapters.inngest, { workerId, limit });
      await deps.dispatchPhones?.(executor);
      return report;
    }
  });

  const middleware = serve({
    client,
    functions: [...functions],
    servePath: '/api/inngest'
  });

  return {
    client,
    functions,
    middleware
  };
}

export function createDispatchRouter(deps: {
  readonly requireUser: (req: Request, res: Response, next: NextFunction) => void;
  readonly foundation: PlatformFoundation;
  readonly getExecutor: () => Promise<{ readonly executor: PostgresExecutor; readonly release: () => Promise<void> } | null>;
}): Router {
  const router = Router();
  router.use(deps.requireUser);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/contractor/jobs', async (req: AuthenticatedRequest, res, next) => {
    try {
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Dispatch requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const inbox = await listContractorJobInbox(handle.executor, req.user!.id);
        return res.json(inbox);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.get('/eligible-contractors', async (req: AuthenticatedRequest, res, next) => {
    try {
      const organizationId = String(req.query.organizationId || '');
      const complaintId = String(req.query.complaintId || '');
      const trade = String(req.query.trade || '');
      const tradeParsed = z
        .enum([
          'plumbing',
          'heating_hvac',
          'electrical',
          'locks_security',
          'appliances',
          'general_maintenance'
        ])
        .safeParse(trade);
      if (
        !z.string().uuid().safeParse(organizationId).success ||
        !z.string().uuid().safeParse(complaintId).success ||
        !tradeParsed.success
      ) {
        return res.status(400).json({ error: 'Provide valid organizationId, complaintId, and trade.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Dispatch requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, organizationId);
        if (!actor || (actor.role !== 'manager' && actor.role !== 'owner')) {
          return res.status(403).json({ error: 'Manager membership required.' });
        }
        const selection = await selectEligibleContractorsForComplaint(handle.executor, {
          organizationId,
          complaintId,
          trade: tradeParsed.data
        });
        return res.json(selection);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/offers/:offerId/respond', async (req: AuthenticatedRequest, res, next) => {
    try {
      const offerId = String(req.params.offerId || '');
      const parsed = OfferRespondSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(offerId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid offer response payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Dispatch requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(
          handle.executor,
          req.user!.id,
          parsed.data.organizationId
        );
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await respondToWorkOrderOffer(handle.executor, {
          organizationId: parsed.data.organizationId,
          offerId,
          actorUserId: actor.userId,
          actorType: actor.role === 'owner' ? 'manager' : actor.role,
          decision: parsed.data.decision,
          expectedWorkOrderVersion: parsed.data.expectedWorkOrderVersion,
          availabilitySlotId: parsed.data.availabilitySlotId ?? null,
          declineReason: parsed.data.declineReason ?? null,
          idempotencyKey: parsed.data.idempotencyKey ?? null
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/conflict|expired|not available/i.test(msg)) {
        return res.status(409).json({ error: msg });
      }
      if (/Forbidden|Unauthorized/i.test(msg)) {
        return res.status(403).json({ error: msg });
      }
      return next(error);
    }
  });

  router.post('/appointments/:appointmentId/respond', async (req: AuthenticatedRequest, res, next) => {
    try {
      const appointmentId = String(req.params.appointmentId || '');
      const parsed = AppointmentRespondSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(appointmentId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid appointment action payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Dispatch requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(
          handle.executor,
          req.user!.id,
          parsed.data.organizationId
        );
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await manageAppointment(handle.executor, {
          organizationId: parsed.data.organizationId,
          appointmentId,
          actorUserId: actor.userId,
          actorType: actor.role === 'owner' ? 'manager' : actor.role,
          action: parsed.data.action,
          expectedAppointmentVersion: parsed.data.expectedAppointmentVersion,
          newAvailabilitySlotId: parsed.data.newAvailabilitySlotId ?? null,
          reason: parsed.data.reason ?? null,
          idempotencyKey: parsed.data.idempotencyKey ?? null
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/conflict|not available/i.test(msg)) {
        return res.status(409).json({ error: msg });
      }
      if (/Forbidden|Unauthorized/i.test(msg)) {
        return res.status(403).json({ error: msg });
      }
      return next(error);
    }
  });

  router.post('/work-orders/:workOrderId/execution', async (req: AuthenticatedRequest, res, next) => {
    try {
      const workOrderId = String(req.params.workOrderId || '');
      const parsed = ExecutionAdvanceSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(workOrderId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid work order execution payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Dispatch requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(
          handle.executor,
          req.user!.id,
          parsed.data.organizationId
        );
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await advanceWorkOrderExecution(handle.executor, {
          organizationId: parsed.data.organizationId,
          workOrderId,
          actorUserId: actor.userId,
          actorType: actor.role === 'owner' ? 'manager' : actor.role,
          action: parsed.data.action,
          expectedWorkOrderVersion: parsed.data.expectedWorkOrderVersion,
          summary: parsed.data.summary ?? null,
          evidenceFile: parsed.data.evidenceFile ?? null,
          idempotencyKey: parsed.data.idempotencyKey ?? null
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/conflict|must be/i.test(msg)) {
        return res.status(409).json({ error: msg });
      }
      if (/Forbidden|Unauthorized/i.test(msg)) {
        return res.status(403).json({ error: msg });
      }
      return next(error);
    }
  });

  router.get('/exceptions', async (req: AuthenticatedRequest, res, next) => {
    try {
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Dispatch requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const exceptions = await listManagerExceptionQueue(handle.executor, req.user!.id);
        return res.json({ exceptions });
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/reconcile', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = OrgBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Provide organizationId.' });
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Outbox reconciliation requires Postgres DATABASE_URL.' });
      }
      try {
        const actor = await resolveActorMembership(
          handle.executor,
          req.user!.id,
          parsed.data.organizationId
        );
        if (!actor || (actor.role !== 'manager' && actor.role !== 'owner')) {
          return res.status(403).json({ error: 'Manager membership required.' });
        }
        const report = await reconcileOutboxToInngest(
          handle.executor,
          deps.foundation.adapters.inngest,
          { workerId: `manager-reconcile:${actor.userId}` }
        );
        return res.json(report);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/dead-letters/:deadLetterId/replay', async (req: AuthenticatedRequest, res, next) => {
    try {
      const deadLetterId = String(req.params.deadLetterId || '');
      const parsed = OrgBodySchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(deadLetterId).success || !parsed.success) {
        return res.status(400).json({ error: 'Provide valid deadLetterId and organizationId.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Dead-letter replay requires Postgres DATABASE_URL.' });
      }
      try {
        const actor = await resolveActorMembership(
          handle.executor,
          req.user!.id,
          parsed.data.organizationId
        );
        if (!actor || (actor.role !== 'manager' && actor.role !== 'owner')) {
          return res.status(403).json({ error: 'Manager membership required.' });
        }
        const correlationId = `corr-dl-replay-${randomBytes(5).toString('hex')}`;
        const result = await replayDeadLetterWorkflow(
          handle.executor,
          actor,
          deadLetterId,
          correlationId
        );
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
