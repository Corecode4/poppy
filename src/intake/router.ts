import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { resolveActorMembership } from '../db/queries.ts';
import type { PostgresExecutor } from '../db/types.ts';
import {
  completeMissingIntakeFacts,
  listIntakeTriageQueue,
  submitStructuredIntake,
  updatePropertyEmergencyContact
} from './service.ts';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    handle: string;
  };
}

const SubmitIntakeSchema = z
  .object({
    organizationId: z.string().uuid(),
    channel: z.enum(['web_text', 'in_app_voice', 'android_app', 'manager_console']).default('web_text'),
    language: z.enum(['de', 'en']).default('de'),
    unitId: z.string().uuid().optional().nullable(),
    title: z.string().trim().min(2).max(200).optional(),
    symptoms: z.string().trim().min(3).max(4000),
    onsetDescription: z.string().trim().max(500).optional().nullable(),
    locationInUnit: z.string().trim().max(200).optional().nullable(),
    accessPreferences: z.string().trim().max(500).optional().nullable(),
    severityIndicators: z.array(z.string().trim().max(80)).max(10).optional(),
    photo: z
      .object({
        mimeType: z.string(),
        dataBase64: z.string().min(4)
      })
      .optional()
      .nullable(),
    duplicateOfComplaintId: z.string().uuid().optional().nullable(),
    duplicateAction: z.enum(['prompt', 'link', 'create_new']).optional(),
    idempotencyKey: z.string().trim().min(6).max(120).optional()
  })
  .strict();

const CompleteFactsSchema = z
  .object({
    organizationId: z.string().uuid(),
    expectedVersion: z.number().int().min(1),
    onsetDescription: z.string().trim().max(500).optional().nullable(),
    locationInUnit: z.string().trim().max(200).optional().nullable(),
    accessPreferences: z.string().trim().max(500).optional().nullable(),
    additionalSymptoms: z.string().trim().max(2000).optional().nullable(),
    idempotencyKey: z.string().trim().min(6).max(120).optional()
  })
  .strict();

const EmergencyContactSchema = z
  .object({
    organizationId: z.string().uuid(),
    emergencyContactName: z.string().trim().min(2).max(160),
    emergencyContactPhone: z.string().trim().min(3).max(60),
    emergencyInstructionsDe: z.string().trim().max(1000).optional().nullable(),
    emergencyInstructionsEn: z.string().trim().max(1000).optional().nullable()
  })
  .strict();

export function createIntakeRouter(deps: {
  readonly requireUser: (req: Request, res: Response, next: NextFunction) => void;
  readonly getExecutor: () => Promise<{ readonly executor: PostgresExecutor; readonly release: () => Promise<void> } | null>;
  readonly runtimeSecrets?: readonly string[];
}): Router {
  const router = Router();
  router.use(deps.requireUser);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.get('/cases', async (req: AuthenticatedRequest, res, next) => {
    try {
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Structured intake requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const cases = await listIntakeTriageQueue(handle.executor, req.user!.id);
        return res.json({ cases });
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/complaints', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = SubmitIntakeSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid structured complaint intake payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Structured intake requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });

        const result = await submitStructuredIntake(handle.executor, actor, {
          ...parsed.data,
          runtimeSecrets: deps.runtimeSecrets
        });

        if (result.outcome === 'blocked_malicious') return res.status(400).json(result);
        if (result.outcome === 'error') {
          return res.status(result.reasonCode === 'ROLE_FORBIDDEN' ? 403 : 400).json(result);
        }
        if (result.outcome === 'duplicate_confirmation_required') {
          return res.status(409).json(result);
        }
        return res.status(201).json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/complaints/:id/complete-facts', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      const parsed = CompleteFactsSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(id).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid missing-facts completion payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Structured intake requires Postgres DATABASE_URL configuration.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });

        const result = await completeMissingIntakeFacts(handle.executor, actor, {
          complaintId: id,
          ...parsed.data
        });
        if (!result.ok) {
          return res.status(result.reasonCode === 'NOT_FOUND_OR_UNAUTHORIZED' ? 404 : 400).json(result);
        }
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.patch('/properties/:propertyId/emergency-contact', async (req: AuthenticatedRequest, res, next) => {
    try {
      const propertyId = String(req.params.propertyId || '');
      const parsed = EmergencyContactSchema.safeParse(req.body ?? {});
      if (!z.string().uuid().safeParse(propertyId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid property emergency contact payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) {
        return res.status(503).json({ error: 'Property configuration requires Postgres DATABASE_URL.' });
      }
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await updatePropertyEmergencyContact(handle.executor, actor, {
          propertyId,
          ...parsed.data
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
