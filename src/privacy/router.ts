import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { PostgresExecutor } from '../db/types.ts';
import { resolvePortalSessionByEmail } from '../portal/service.ts';
import {
  anonymizePersonalDataDsar,
  exportPersonalDataDsar,
  listPrivacyRequests,
  runOperationalRetentionPurge
} from './service.ts';

interface AuthenticatedRequest extends Request {
  user?: { readonly id: string; readonly email: string; readonly handle: string };
  traceId?: string;
}

export interface PrivacyRouterDependencies {
  readonly allowDemoFixtures?: boolean;
  readonly requireUser: (req: Request, res: Response, next: NextFunction) => unknown;
  readonly getExecutor: () => Promise<{
    readonly executor: PostgresExecutor;
    readonly release: () => Promise<void>;
  } | null>;
}

const UUID = z.string().uuid();

const ExportSchema = z
  .object({
    targetUserId: UUID.optional()
  })
  .strict();

const EraseSchema = z
  .object({
    targetUserId: UUID.optional(),
    reason: z.string().trim().min(5).max(500).optional()
  })
  .strict();

export function createPrivacyRouter(deps: PrivacyRouterDependencies): Router {
  const router = Router();
  router.use(deps.requireUser);

  async function withActor(
    req: AuthenticatedRequest,
    res: Response,
    fn: (ctx: {
      readonly executor: PostgresExecutor;
      readonly session: NonNullable<Awaited<ReturnType<typeof resolvePortalSessionByEmail>>>;
    }) => Promise<void>
  ): Promise<void> {
    const handle = await deps.getExecutor();
    if (!handle) {
      res.status(503).json({ error: 'PostgreSQL privacy service not configured (missing DATABASE_URL).' });
      return;
    }
    try {
      const email = req.user?.email ?? '';
      const session = await resolvePortalSessionByEmail(handle.executor, email, {
        allowDemoFixtures: deps.allowDemoFixtures ?? false, authenticatedUserId: req.user!.id
      });
      if (!session) {
        res.status(403).json({ error: 'Forbidden: no active organization membership for account.' });
        return;
      }
      await fn({ executor: handle.executor, session });
    } finally {
      await handle.release();
    }
  }

  router.get('/requests', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withActor(req, res, async ({ executor, session }) => {
        const requests = await listPrivacyRequests(executor, session.actor);
        res.set('Cache-Control', 'no-store').json({ requests });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/dsar/export', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = ExportSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Invalid DSAR export request.' });
      await withActor(req, res, async ({ executor, session }) => {
        const result = await exportPersonalDataDsar(executor, session.actor, {
          targetUserId: parsed.data.targetUserId,
          correlationId: req.traceId
        });
        res.set('Cache-Control', 'no-store').json(result);
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Forbidden/i.test(msg)) return res.status(403).json({ error: msg });
      if (/not hold a membership/i.test(msg)) return res.status(404).json({ error: msg });
      next(error);
    }
  });

  router.post('/dsar/erase', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = EraseSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Invalid DSAR erasure request.' });
      await withActor(req, res, async ({ executor, session }) => {
        const result = await anonymizePersonalDataDsar(executor, session.actor, {
          targetUserId: parsed.data.targetUserId,
          reason: parsed.data.reason,
          correlationId: req.traceId
        });
        res.set('Cache-Control', 'no-store').json(result);
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Forbidden/i.test(msg)) return res.status(403).json({ error: msg });
      if (/not found/i.test(msg)) return res.status(404).json({ error: msg });
      next(error);
    }
  });

  router.post('/retention/purge', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withActor(req, res, async ({ executor, session }) => {
        const result = await runOperationalRetentionPurge(executor, session.actor);
        res.set('Cache-Control', 'no-store').json(result);
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Forbidden/i.test(msg)) return res.status(403).json({ error: msg });
      next(error);
    }
  });

  return router;
}
