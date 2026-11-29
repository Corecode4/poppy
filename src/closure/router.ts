import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { resolveActorMembership } from '../db/queries.ts';
import type { PostgresExecutor } from '../db/types.ts';
import {
  approveExceptionClosure,
  closeVerifiedComplaint,
  formatOperationalReportCsv,
  getCaseClosureSummary,
  getManagerOperationalReports,
  reopenOrDisputeComplaint,
  requestExceptionClosureApproval
} from './service.ts';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    handle: string;
  };
}

const UUID = z.string().uuid();

const RequestExceptionSchema = z
  .object({
    organizationId: UUID,
    reason: z.string().trim().min(10).max(1000)
  })
  .strict();

const ApproveExceptionSchema = z
  .object({
    organizationId: UUID,
    decisionNote: z.string().trim().min(5).max(1000)
  })
  .strict();

const CloseComplaintSchema = z
  .object({
    organizationId: UUID,
    expectedVersion: z.number().int().min(1),
    summaryNote: z.string().trim().min(5).max(2000),
    exceptionApprovalId: UUID.optional().nullable(),
    idempotencyKey: z.string().trim().min(6).max(120).optional()
  })
  .strict();

const ReopenDisputeSchema = z
  .object({
    organizationId: UUID,
    expectedVersion: z.number().int().min(1),
    reason: z.string().trim().min(5).max(2000),
    disputeEvidenceFile: z
      .object({ mimeType: z.string(), dataBase64: z.string().min(4) })
      .optional()
      .nullable(),
    idempotencyKey: z.string().trim().min(6).max(120).optional()
  })
  .strict();

export function createClosureRouter(deps: {
  readonly requireUser: (req: Request, res: Response, next: NextFunction) => void;
  readonly getExecutor: () => Promise<{ readonly executor: PostgresExecutor; readonly release: () => Promise<void> } | null>;
}): Router {
  const router = Router();
  router.use(deps.requireUser);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.post('/complaints/:complaintId/exception-request', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const parsed = RequestExceptionSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(complaintId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid exception closure request payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) return res.status(503).json({ error: 'Requires Postgres DATABASE_URL.' });
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await requestExceptionClosureApproval(handle.executor, actor, {
          complaintId,
          reason: parsed.data.reason
        });
        return res.status(201).json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/approvals/:approvalId/approve-exception', async (req: AuthenticatedRequest, res, next) => {
    try {
      const approvalId = String(req.params.approvalId || '');
      const parsed = ApproveExceptionSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(approvalId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid exception approval payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) return res.status(503).json({ error: 'Requires Postgres DATABASE_URL.' });
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await approveExceptionClosure(handle.executor, actor, {
          approvalId,
          decisionNote: parsed.data.decisionNote
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.post('/complaints/:complaintId/close', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const parsed = CloseComplaintSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(complaintId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid complaint closure payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) return res.status(503).json({ error: 'Requires Postgres DATABASE_URL.' });
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await closeVerifiedComplaint(handle.executor, actor, {
          complaintId,
          ...parsed.data
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Premature closure blocked/i.test(msg)) return res.status(409).json({ error: msg });
      if (/Forbidden|Unauthorized/i.test(msg)) return res.status(403).json({ error: msg });
      if (/conflict/i.test(msg)) return res.status(409).json({ error: msg });
      return next(error);
    }
  });

  router.post('/complaints/:complaintId/reopen', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const parsed = ReopenDisputeSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(complaintId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid reopen/dispute payload.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) return res.status(503).json({ error: 'Requires Postgres DATABASE_URL.' });
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, parsed.data.organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const result = await reopenOrDisputeComplaint(handle.executor, actor, {
          complaintId,
          ...parsed.data
        });
        return res.json(result);
      } finally {
        await handle.release();
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Forbidden|Unauthorized/i.test(msg)) return res.status(403).json({ error: msg });
      if (/conflict/i.test(msg)) return res.status(409).json({ error: msg });
      return next(error);
    }
  });

  router.get('/complaints/:complaintId/summary', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const organizationId = String(req.query.organizationId || '');
      if (!UUID.safeParse(complaintId).success || !UUID.safeParse(organizationId).success) {
        return res.status(400).json({ error: 'Provide valid complaintId and organizationId.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) return res.status(503).json({ error: 'Requires Postgres DATABASE_URL.' });
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const summary = await getCaseClosureSummary(handle.executor, actor, complaintId);
        return res.json(summary);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  router.get('/reports/operational', async (req: AuthenticatedRequest, res, next) => {
    try {
      const organizationId = String(req.query.organizationId || '');
      if (!UUID.safeParse(organizationId).success) {
        return res.status(400).json({ error: 'Provide valid organizationId.' });
      }
      const handle = await deps.getExecutor();
      if (!handle) return res.status(503).json({ error: 'Requires Postgres DATABASE_URL.' });
      try {
        const actor = await resolveActorMembership(handle.executor, req.user!.id, organizationId);
        if (!actor) return res.status(403).json({ error: 'Organization membership required.' });
        const report = await getManagerOperationalReports(handle.executor, actor);
        if (req.query.format === 'csv') {
          res.type('text/csv; charset=utf-8');
          return res.send(formatOperationalReportCsv(report));
        }
        return res.json(report);
      } finally {
        await handle.release();
      }
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
