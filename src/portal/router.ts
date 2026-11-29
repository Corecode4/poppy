import { randomBytes } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { PlatformFoundation } from '../adapters/registry.ts';
import { transitionComplaintStatusAtomic } from '../db/queries.ts';
import type { PostgresExecutor } from '../db/types.ts';
import { submitStructuredIntake } from '../intake/service.ts';
import {
  advanceWorkOrderExecution,
  manageAppointment,
  replayDeadLetterWorkflow,
  respondToWorkOrderOffer
} from '../dispatch/service.ts';
import { createVoiceCallSession, setCallRecordingOptIn } from '../voice/call-sessions.ts';
import {
  closeVerifiedComplaint,
  formatOperationalReportCsv,
  getCaseClosureSummary,
  getManagerOperationalReports,
  reopenOrDisputeComplaint
} from '../closure/service.ts';
import type { PortalRealtimeHub } from './realtime-hub.ts';
import {
  addContractorAvailabilitySlot,
  createManagerInvite,
  createManagerProperty,
  createManagerUnit,
  decideManagerApproval,
  getContractorPortalOverview,
  getManagerPortalOverview,
  getNotificationsAndPreferences,
  getPortalCaseDetail,
  listManagerAuditEvents,
  listPortalCases,
  markPortalNotificationRead,
  postPortalCaseMessage,
  resolvePortalSessionByEmail,
  acceptPortalInvite,
  setCaseAutonomyOverride,
  setOrganizationAutonomySwitch,
  submitTenantVerificationOrFeedback,
  updateContractorAvailabilitySlot,
  updateManagerContractorApproval,
  updateManagerMembership,
  updateManagerPolicy,
  updatePortalPreferences,
  uploadPortalCaseEvidence,
  type ResolvedPortalSession
} from './service.ts';

interface AuthenticatedRequest extends Request {
  user?: {
    id: string;
    email: string;
    handle: string;
  };
}

const UUID = z.string().uuid();

const TenantReportSchema = z
  .object({
    language: z.enum(['de', 'en']).default('de'),
    title: z.string().trim().min(2).max(200).optional(),
    symptoms: z.string().trim().min(3).max(4000),
    onsetDescription: z.string().trim().max(500).optional().nullable(),
    locationInUnit: z.string().trim().max(200).optional().nullable(),
    accessPreferences: z.string().trim().max(500).optional().nullable(),
    photo: z
      .object({ mimeType: z.string(), dataBase64: z.string().min(4) })
      .optional()
      .nullable(),
    duplicateAction: z.enum(['prompt', 'link', 'create_new']).optional(),
    duplicateOfComplaintId: UUID.optional().nullable()
  })
  .strict();

const CaseMessageSchema = z.object({ body: z.string().trim().min(1).max(4000) }).strict();

const EvidenceUploadSchema = z
  .object({
    mimeType: z.string(),
    dataBase64: z.string().min(4),
    purpose: z.enum(['intake_evidence', 'completion_evidence', 'dispute_evidence', 'other']).optional()
  })
  .strict();

const VerifyFeedbackSchema = z
  .object({
    action: z.enum(['verify_resolution', 'reopen', 'feedback']),
    expectedVersion: z.number().int().min(1),
    rating: z.number().int().min(1).max(5).optional().nullable(),
    comment: z.string().trim().max(2000).optional().nullable()
  })
  .strict();

const PreferencesSchema = z
  .object({
    inAppEnabled: z.boolean().optional(),
    pushEnabled: z.boolean().optional(),
    emailEnabled: z.boolean().optional(),
    urgentOnly: z.boolean().optional(),
    quietHoursStart: z
      .string()
      .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)
      .nullable()
      .optional(),
    quietHoursEnd: z
      .string()
      .regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/)
      .nullable()
      .optional(),
    preferredLanguage: z.enum(['de', 'en']).optional()
  })
  .strict();

const AvailabilityCreateSchema = z
  .object({
    startsAt: z.string().datetime({ offset: true }),
    endsAt: z.string().datetime({ offset: true })
  })
  .strict();

const AvailabilityUpdateSchema = z
  .object({
    status: z.enum(['available', 'unavailable']),
    expectedVersion: z.number().int().min(1)
  })
  .strict();

const OfferRespondSchema = z
  .object({
    decision: z.enum(['accept', 'decline']),
    expectedWorkOrderVersion: z.number().int().min(1),
    availabilitySlotId: UUID.optional().nullable(),
    declineReason: z.string().trim().max(500).optional().nullable()
  })
  .strict();

const AppointmentRespondSchema = z
  .object({
    action: z.enum(['confirm', 'reschedule', 'cancel', 'no_show']),
    expectedAppointmentVersion: z.number().int().min(1),
    newAvailabilitySlotId: UUID.optional().nullable(),
    reason: z.string().trim().max(500).optional().nullable()
  })
  .strict();

const ExecutionAdvanceSchema = z
  .object({
    action: z.enum(['start_work', 'submit_completion']),
    expectedWorkOrderVersion: z.number().int().min(1),
    summary: z.string().trim().max(2000).optional().nullable(),
    evidenceFile: z
      .object({ mimeType: z.string(), dataBase64: z.string().min(4) })
      .optional()
      .nullable()
  })
  .strict();

const PropertyCreateSchema = z
  .object({
    propertyCode: z.string().trim().regex(/^[A-Za-z]{2,6}-[0-9]{2,6}$/),
    name: z.string().trim().min(2).max(160),
    streetAddress: z.string().trim().min(2).max(200),
    postalCode: z.string().trim().min(3).max(20),
    city: z.string().trim().min(2).max(120),
    emergencyContactName: z.string().trim().max(160).optional().nullable(),
    emergencyContactPhone: z.string().trim().max(60).optional().nullable()
  })
  .strict();

const UnitCreateSchema = z
  .object({
    propertyId: UUID,
    unitCode: z.string().trim().min(1).max(40),
    floor: z.string().trim().max(40).optional().nullable()
  })
  .strict();

const InviteCreateSchema = z
  .object({
    email: z.string().email(),
    role: z.enum(['manager', 'contractor', 'tenant']),
    unitId: UUID.optional().nullable(),
    companyName: z.string().trim().max(160).optional().nullable()
  })
  .strict();

const MembershipUpdateSchema = z
  .object({
    role: z.enum(['manager', 'contractor', 'tenant']).optional(),
    status: z.enum(['active', 'suspended', 'revoked']).optional()
  })
  .strict();

const VendorUpdateSchema = z
  .object({
    isApproved: z.boolean(),
    trades: z.array(z.enum(['plumbing','heating_hvac','electrical','locks_security','appliances','general_maintenance'])).max(6).optional(),
    expectedVersion: z.number().int().positive().optional(),
    servicePostalPrefixes: z.array(z.string().trim().min(2).max(10)).max(20).optional()
  })
  .strict();

const PolicyUpdateSchema = z
  .object({
    autonomyMode: z.enum(['routine_preauthorized_only', 'assist_only', 'disabled']).optional(),
    maxPreauthorizedSpendCents: z.number().int().min(0).max(500_000).optional(),
    slaEmergencyMinutes: z.number().int().min(5).max(240).optional(),
    slaUrgentMinutes: z.number().int().min(15).max(1440).optional(),
    slaRoutineHours: z.number().int().min(4).max(720).optional()
  })
  .strict();

const OrgAutonomySchema = z.object({ autonomyEnabled: z.boolean() }).strict();

const CaseAutonomySchema = z
  .object({
    autonomyOverride: z.boolean().nullable(),
    expectedVersion: z.number().int().min(1)
  })
  .strict();

const ApprovalDecisionSchema = z
  .object({
    decision: z.enum(['approved', 'rejected']),
    note: z.string().trim().max(1000).optional().nullable()
  })
  .strict();

const ManualStatusOverrideSchema = z
  .object({
    toStatus: z.enum([
      'triaged',
      'awaiting_assignment',
      'assigned',
      'scheduled',
      'in_progress',
      'awaiting_verification',
      'escalated',
      'cancelled'
    ]),
    reason: z.string().trim().min(3).max(500),
    expectedVersion: z.number().int().min(1)
  })
  .strict();

export function createPortalRouter(deps: {
  readonly sendInvitation?: (email: string, role: string, code: string) => Promise<void>;
  readonly requireUser: (req: Request, res: Response, next: NextFunction) => void;
  readonly foundation: PlatformFoundation;
  readonly realtimeHub: PortalRealtimeHub;
  readonly getExecutor: () => Promise<{ readonly executor: PostgresExecutor; readonly release: () => Promise<void> } | null>;
  readonly runtimeSecrets?: readonly string[];
}): Router {
  const router = Router();
  router.use(deps.requireUser);
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  const allowDemoFixtures =
    deps.foundation.config.appEnv !== 'production' ||
    deps.foundation.config.featureFlags.demoFixturesEnabled;

  router.post('/invites/accept', async (req: AuthenticatedRequest, res) => {
    const code = req.body?.code;
    if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(code)) return res.status(400).json({ error: 'Invalid invitation.' });
    const handle = await deps.getExecutor();
    if (!handle) return res.status(503).json({ error: 'The organization database is unavailable.' });
    try {
      return res.json(await acceptPortalInvite(handle.executor, req.user!, code, allowDemoFixtures));
    } finally { await handle.release(); }
  });

  async function withPortalSession(
    req: AuthenticatedRequest,
    res: Response,
    fn: (ctx: { readonly executor: PostgresExecutor; readonly session: ResolvedPortalSession }) => Promise<void>
  ): Promise<void> {
    const handle = await deps.getExecutor();
    if (!handle) {
      res.status(503).json({
        error: 'Customer portals require PostgreSQL DATABASE_URL configuration.',
        syncState: 'failed'
      });
      return;
    }
    try {
      const session = await resolvePortalSessionByEmail(handle.executor, req.user!.email, {
        allowDemoFixtures, authenticatedUserId: req.user!.id,
        requestedOrgId: UUID.safeParse(req.get('X-Poppy-Organization')).data
      });
      if (!session) {
        res.status(403).json({
          error: 'No active organization membership found for this account.',
          syncState: 'failed'
        });
        return;
      }
      await fn({ executor: handle.executor, session });
    } finally {
      await handle.release();
    }
  }

  // 1. Authoritative Session Bootstrap & Realtime Transport Metadata
  router.get('/session', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ executor, session }) => {
        const notifData = await getNotificationsAndPreferences(executor, session.actor);
        res.json({
          profile: session.profile,
          organization: session.organization,
          role: session.actor.role,
          contractorId: session.contractorId,
          unreadNotifications: notifData.unreadCount,
          preferences: notifData.preferences,
          financeModuleDeferred: true,
          realtime: {
            transport: deps.foundation.config.database.supabaseConfigured
              ? 'supabase_or_sse'
              : 'sse_with_polling_fallback',
            streamPath: '/api/portal/stream',
            pollFallbackMs: 8000
          }
        });
      });
    } catch (error) {
      next(error);
    }
  });

  // 2. Authorized Organization-Scoped SSE Live Stream (unsubscribes cleanly on close / logout)
  router.get('/stream', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ session }) => {
        deps.realtimeHub.subscribe({
          organizationId: session.actor.organizationId,
          userId: session.actor.userId,
          res
        });
      });
    } catch (error) {
      next(error);
    }
  });

  // Cleanly disconnect SSE subscribers upon explicit portal logout signal
  router.post('/stream/unsubscribe', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ session }) => {
        const disconnected = deps.realtimeHub.disconnectUser(session.actor.userId);
        res.json({ unsubscribed: true, disconnected });
      });
    } catch (error) {
      next(error);
    }
  });

  // 3. Shared Cases (RLS-scoped: tenant sees own, contractor sees offered/assigned, manager sees org)
  router.get('/cases', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ executor, session }) => {
        const result = await listPortalCases(executor, session.actor, {
          q: typeof req.query.q === 'string' ? req.query.q : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          urgency: typeof req.query.urgency === 'string' ? req.query.urgency : undefined,
          page: Number(req.query.page || 1),
          pageSize: Number(req.query.pageSize || 10)
        });
        res.json(result);
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/cases/:id', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      if (!UUID.safeParse(id).success) {
        return res.status(400).json({ error: 'Invalid complaint ID.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const detail = await getPortalCaseDetail(executor, session.actor, id);
        if (!detail) {
          res.status(404).json({ error: 'Case not found or access denied.' });
          return;
        }
        res.json(detail);
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/cases/:id/messages', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      const parsed = CaseMessageSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(id).success || !parsed.success) {
        return res.status(400).json({ error: 'Provide a valid message up to 4,000 characters.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const posted = await postPortalCaseMessage(executor, session.actor, {
          complaintId: id,
          body: parsed.data.body
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'message',
          entityId: id,
          eventType: 'message.posted',
          committedAt: posted.createdAt
        });
        res.status(201).json({ ...posted, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/cases/:id/evidence', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      const parsed = EvidenceUploadSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(id).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid evidence upload payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const uploaded = await uploadPortalCaseEvidence(executor, session.actor, {
          complaintId: id,
          ...parsed.data
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'complaint',
          entityId: id,
          eventType: 'evidence.uploaded',
          committedAt: new Date().toISOString()
        });
        res.status(201).json({ ...uploaded, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  // 4. Tenant Portal Mutations (report issue, call @poppy_ai, verify/reopen/feedback, confirm/reschedule appointment)
  router.post('/tenant/report', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = TenantReportSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid maintenance report payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        if (session.actor.role !== 'tenant') {
          res.status(403).json({ error: 'Forbidden: tenant role required for tenant intake.' });
          return;
        }
        const result = await submitStructuredIntake(executor, session.actor, {
          channel: 'web_text',
          language: parsed.data.language,
          title: parsed.data.title,
          symptoms: parsed.data.symptoms,
          onsetDescription: parsed.data.onsetDescription ?? null,
          locationInUnit: parsed.data.locationInUnit ?? null,
          accessPreferences: parsed.data.accessPreferences ?? null,
          photo: parsed.data.photo ?? null,
          duplicateAction: parsed.data.duplicateAction ?? 'prompt',
          duplicateOfComplaintId: parsed.data.duplicateOfComplaintId ?? null,
          runtimeSecrets: deps.runtimeSecrets
        });
        if (result.outcome === 'blocked_malicious') {
          res.status(400).json({ ...result, syncState: 'failed' });
          return;
        }
        if (result.outcome === 'duplicate_confirmation_required') {
          res.status(409).json({ ...result, syncState: 'pending' });
          return;
        }
        if (result.outcome === 'error') {
          res.status(400).json({ ...result, syncState: 'failed' });
          return;
        }
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'complaint',
          entityId: result.complaintId!,
          eventType: 'complaint.created',
          committedAt: new Date().toISOString()
        });
        res.status(201).json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/tenant/call-ai', async (req: AuthenticatedRequest, res, next) => {
    try {
      const language = req.body?.language === 'en' ? 'en' : 'de';
      const recordingOptIn = Boolean(req.body?.recordingOptIn);
      const complaintId =
        typeof req.body?.complaintId === 'string' && UUID.safeParse(req.body.complaintId).success
          ? req.body.complaintId
          : null;
      await withPortalSession(req, res, async ({ executor, session }) => {
        const corr = `corr-portal-call-${randomBytes(4).toString('hex')}`;
        const call = await createVoiceCallSession(executor, session.actor, {
          targetUsername: 'poppy_ai',
          language,
          complaintId,
          aiDisclosureAcknowledged: true,
          correlationId: corr
        });
        if (!call.ok) {
          res.status(403).json({ error: call.error, reasonCode: call.reasonCode, syncState: 'failed' });
          return;
        }
        let finalSession = call.session;
        if (recordingOptIn) {
          finalSession = await setCallRecordingOptIn(executor, session.actor, call.session.id, true, corr);
        }
        res.status(201).json({
          sessionId: finalSession.id,
          status: finalSession.status,
          recordingOptIn: finalSession.recording_opt_in,
          aiDisclosure: call.aiDisclosure,
          syncState: 'confirmed'
        });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/cases/:id/verify', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      const parsed = VerifyFeedbackSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(id).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid verification/feedback payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const out = await submitTenantVerificationOrFeedback(executor, session.actor, {
          complaintId: id,
          ...parsed.data
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'complaint',
          entityId: id,
          eventType: `complaint.${parsed.data.action}`,
          committedAt: new Date().toISOString()
        });
        res.json({ ...out, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/appointments/:appointmentId/respond', async (req: AuthenticatedRequest, res, next) => {
    try {
      const appointmentId = String(req.params.appointmentId || '');
      const parsed = AppointmentRespondSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(appointmentId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid appointment action payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const result = await manageAppointment(executor, {
          organizationId: session.actor.organizationId,
          appointmentId,
          actorUserId: session.actor.userId,
          actorType: session.actor.role === 'owner' ? 'manager' : session.actor.role,
          action: parsed.data.action,
          expectedAppointmentVersion: parsed.data.expectedAppointmentVersion,
          newAvailabilitySlotId: parsed.data.newAvailabilitySlotId ?? null,
          reason: parsed.data.reason ?? null
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'appointment',
          entityId: appointmentId,
          eventType: `appointment.${parsed.data.action}`,
          committedAt: new Date().toISOString(),
          version: result.appointmentVersion
        });
        res.json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/conflict|not available/i.test(msg)) return res.status(409).json({ error: msg, syncState: 'failed' });
      if (/Forbidden|Unauthorized/i.test(msg)) return res.status(403).json({ error: msg, syncState: 'failed' });
      next(error);
    }
  });

  // 5. Notifications & Preferences (all authenticated members)
  router.get('/notifications', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ executor, session }) => {
        const data = await getNotificationsAndPreferences(executor, session.actor);
        res.json(data);
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/notifications/:id/read', async (req: AuthenticatedRequest, res, next) => {
    try {
      const id = String(req.params.id || '');
      if (id !== 'all' && !UUID.safeParse(id).success) {
        return res.status(400).json({ error: 'Invalid notification ID.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const result = await markPortalNotificationRead(executor, session.actor, id);
        res.json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/preferences', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = PreferencesSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid notification preferences payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const updated = await updatePortalPreferences(executor, session.actor, parsed.data);
        res.json({ ...updated, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  // 6. Contractor Portal Routes (STRICT contractor role check!)
  router.get('/contractor/overview', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ executor, session }) => {
        const data = await getContractorPortalOverview(executor, session.actor, session.contractorId, {
          q: typeof req.query.q === 'string' ? req.query.q : undefined,
          status: typeof req.query.status === 'string' ? req.query.status : undefined,
          page: Number(req.query.page || 1),
          pageSize: Number(req.query.pageSize || 10)
        });
        res.json(data);
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/contractor/availability', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = AvailabilityCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return res.status(400).json({ error: 'Provide valid ISO startsAt and endsAt timestamps.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        if (session.actor.role !== 'contractor' || !session.contractorId) {
          res.status(403).json({ error: 'Forbidden: contractor profile required.' });
          return;
        }
        const slot = await addContractorAvailabilitySlot(
          executor,
          session.actor,
          session.contractorId,
          parsed.data
        );
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'contractor',
          entityId: session.contractorId,
          eventType: 'availability.added',
          committedAt: new Date().toISOString()
        });
        res.status(201).json({ slot, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/contractor/availability/:slotId', async (req: AuthenticatedRequest, res, next) => {
    try {
      const slotId = String(req.params.slotId || '');
      const parsed = AvailabilityUpdateSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(slotId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid availability slot update.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        if (session.actor.role !== 'contractor' || !session.contractorId) {
          res.status(403).json({ error: 'Forbidden: contractor profile required.' });
          return;
        }
        const slot = await updateContractorAvailabilitySlot(
          executor,
          session.actor,
          session.contractorId,
          { slotId, ...parsed.data }
        );
        res.json({ slot, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/contractor/offers/:offerId/respond', async (req: AuthenticatedRequest, res, next) => {
    try {
      const offerId = String(req.params.offerId || '');
      const parsed = OfferRespondSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(offerId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid offer response payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        if (session.actor.role !== 'contractor') {
          res.status(403).json({ error: 'Forbidden: contractor role required.' });
          return;
        }
        const result = await respondToWorkOrderOffer(executor, {
          organizationId: session.actor.organizationId,
          offerId,
          actorUserId: session.actor.userId,
          actorType: 'contractor',
          decision: parsed.data.decision,
          expectedWorkOrderVersion: parsed.data.expectedWorkOrderVersion,
          availabilitySlotId: parsed.data.availabilitySlotId ?? null,
          declineReason: parsed.data.declineReason ?? null
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'work_order',
          entityId: result.workOrderId,
          eventType: `offer.${parsed.data.decision}`,
          committedAt: new Date().toISOString(),
          version: result.workOrderVersion
        });
        res.json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/conflict|expired|not available/i.test(msg)) return res.status(409).json({ error: msg, syncState: 'failed' });
      if (/Forbidden|Unauthorized/i.test(msg)) return res.status(403).json({ error: msg, syncState: 'failed' });
      next(error);
    }
  });

  router.post('/contractor/work-orders/:workOrderId/execution', async (req: AuthenticatedRequest, res, next) => {
    try {
      const workOrderId = String(req.params.workOrderId || '');
      const parsed = ExecutionAdvanceSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(workOrderId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid work order progress payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        if (session.actor.role !== 'contractor') {
          res.status(403).json({ error: 'Forbidden: contractor role required.' });
          return;
        }
        const result = await advanceWorkOrderExecution(executor, {
          organizationId: session.actor.organizationId,
          workOrderId,
          actorUserId: session.actor.userId,
          actorType: 'contractor',
          action: parsed.data.action,
          expectedWorkOrderVersion: parsed.data.expectedWorkOrderVersion,
          summary: parsed.data.summary ?? null,
          evidenceFile: parsed.data.evidenceFile ?? null
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'work_order',
          entityId: workOrderId,
          eventType: `work_order.${parsed.data.action}`,
          committedAt: new Date().toISOString(),
          version: result.workOrderVersion
        });
        res.json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/conflict|must be/i.test(msg)) return res.status(409).json({ error: msg, syncState: 'failed' });
      if (/Forbidden|Unauthorized/i.test(msg)) return res.status(403).json({ error: msg, syncState: 'failed' });
      next(error);
    }
  });

  // 7. Manager Portal Routes (STRICT manager/owner role check!)
  router.get('/manager/overview', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ executor, session }) => {
        const data = await getManagerPortalOverview(executor, session.actor);
        res.json(data);
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/manager/properties', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = PropertyCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Invalid property payload.' });
      await withPortalSession(req, res, async ({ executor, session }) => {
        const property = await createManagerProperty(executor, session.actor, parsed.data);
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'property',
          entityId: String(property.id),
          eventType: 'property.created',
          committedAt: new Date().toISOString()
        });
        res.status(201).json({ property, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/manager/units', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = UnitCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Invalid unit payload.' });
      await withPortalSession(req, res, async ({ executor, session }) => {
        const unit = await createManagerUnit(executor, session.actor, parsed.data);
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'property',
          entityId: parsed.data.propertyId,
          eventType: 'unit.created',
          committedAt: new Date().toISOString()
        });
        res.status(201).json({ unit, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/manager/invites', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = InviteCreateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Invalid invite payload.' });
      await withPortalSession(req, res, async ({ executor, session }) => {
        const created = await createManagerInvite(executor, session.actor, parsed.data);
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'membership',
          entityId: created.invite.id,
          eventType: 'invite.created',
          committedAt: new Date().toISOString()
        });
          let emailDelivered = false;
          if (deps.sendInvitation) {
            try {
              await deps.sendInvitation(created.invite.email, created.invite.role, created.inviteCode);
              emailDelivered = true;
            } catch { /* The manager can share the one-time link if delivery fails. */ }
          }
          res.status(201).json({ ...created, emailDelivered, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/manager/memberships/:membershipId', async (req: AuthenticatedRequest, res, next) => {
    try {
      const membershipId = String(req.params.membershipId || '');
      const parsed = MembershipUpdateSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(membershipId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid membership update.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const updated = await updateManagerMembership(executor, session.actor, {
          membershipId,
          ...parsed.data
        });
        res.json({ membership: updated, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/manager/vendors/:contractorId', async (req: AuthenticatedRequest, res, next) => {
    try {
      const contractorId = String(req.params.contractorId || '');
      const parsed = VendorUpdateSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(contractorId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid vendor update payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const vendor = await updateManagerContractorApproval(executor, session.actor, {
          contractorId,
          ...parsed.data
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'contractor',
          entityId: contractorId,
          eventType: 'vendor.updated',
          committedAt: new Date().toISOString()
        });
        res.json({ vendor, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/manager/policy', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = PolicyUpdateSchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Invalid policy update payload.' });
      await withPortalSession(req, res, async ({ executor, session }) => {
        const policy = await updateManagerPolicy(executor, session.actor, parsed.data);
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'policy',
          entityId: String(policy.id),
          eventType: 'policy.updated',
          committedAt: new Date().toISOString()
        });
        res.json({ policy, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/manager/organization/autonomy', async (req: AuthenticatedRequest, res, next) => {
    try {
      const parsed = OrgAutonomySchema.safeParse(req.body ?? {});
      if (!parsed.success) return res.status(400).json({ error: 'Provide boolean autonomyEnabled.' });
      await withPortalSession(req, res, async ({ executor, session }) => {
        const updated = await setOrganizationAutonomySwitch(
          executor,
          session.actor,
          parsed.data.autonomyEnabled
        );
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'organization',
          entityId: session.actor.organizationId,
          eventType: 'organization.autonomy_toggled',
          committedAt: new Date().toISOString(),
          version: updated.version
        });
        res.json({ ...updated, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/manager/cases/:complaintId/autonomy', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const parsed = CaseAutonomySchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(complaintId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid case autonomy override payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const updated = await setCaseAutonomyOverride(executor, session.actor, {
          complaintId,
          ...parsed.data
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'complaint',
          entityId: complaintId,
          eventType: 'complaint.autonomy_updated',
          committedAt: new Date().toISOString(),
          version: updated.version
        });
        res.json({ ...updated, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/manager/approvals/:approvalId/decide', async (req: AuthenticatedRequest, res, next) => {
    try {
      const approvalId = String(req.params.approvalId || '');
      const parsed = ApprovalDecisionSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(approvalId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid approval decision payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const approval = await decideManagerApproval(executor, session.actor, {
          approvalId,
          ...parsed.data
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'approval',
          entityId: approvalId,
          eventType: `approval.${parsed.data.decision}`,
          committedAt: new Date().toISOString()
        });
        res.json({ approval, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/manager/cases/:complaintId/override-status', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const parsed = ManualStatusOverrideSchema.safeParse(req.body ?? {});
      if (!UUID.safeParse(complaintId).success || !parsed.success) {
        return res.status(400).json({ error: 'Invalid manual status override payload.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        if (session.actor.role !== 'manager' && session.actor.role !== 'owner') {
          res.status(403).json({ error: 'Forbidden: manager role required.' });
          return;
        }
        const corr = `corr-ovr-${randomBytes(5).toString('hex')}`;
        const result = await transitionComplaintStatusAtomic(executor, {
          organizationId: session.actor.organizationId,
          complaintId,
          actorUserId: session.actor.userId,
          actorType: 'manager',
          expectedVersion: parsed.data.expectedVersion,
          toStatus: parsed.data.toStatus,
          reason: parsed.data.reason,
          idempotencyKey: `ovr:${complaintId}:v${parsed.data.expectedVersion}:${parsed.data.toStatus}`,
          correlationId: corr
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'complaint',
          entityId: complaintId,
          eventType: 'complaint.status_overridden',
          committedAt: new Date().toISOString(),
          version: result.version
        });
        res.json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/concurrency|conflict/i.test(msg)) return res.status(409).json({ error: msg, syncState: 'failed' });
      next(error);
    }
  });

  router.post('/manager/dead-letters/:deadLetterId/replay', async (req: AuthenticatedRequest, res, next) => {
    try {
      const deadLetterId = String(req.params.deadLetterId || '');
      if (!UUID.safeParse(deadLetterId).success) {
        return res.status(400).json({ error: 'Invalid deadLetterId.' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const result = await replayDeadLetterWorkflow(executor, session.actor, deadLetterId);
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'approval',
          entityId: deadLetterId,
          eventType: 'dead_letter.replayed',
          committedAt: new Date().toISOString()
        });
        res.json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/manager/audit', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ executor, session }) => {
        const data = await listManagerAuditEvents(executor, session.actor, {
          q: typeof req.query.q === 'string' ? req.query.q : undefined,
          page: Number(req.query.page || 1),
          pageSize: Number(req.query.pageSize || 15)
        });
        res.json(data);
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/manager/reports', async (req: AuthenticatedRequest, res, next) => {
    try {
      await withPortalSession(req, res, async ({ executor, session }) => {
        const report = await getManagerOperationalReports(executor, session.actor);
        if (req.query.format === 'csv') {
          res.type('text/csv; charset=utf-8').send(formatOperationalReportCsv(report));
          return;
        }
        res.json(report);
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/manager/cases/:complaintId/close', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const parsed = z
        .object({
          expectedVersion: z.number().int().min(1),
          summaryNote: z.string().trim().min(5).max(2000),
          exceptionApprovalId: UUID.optional().nullable()
        })
        .strict()
        .safeParse(req.body ?? {});
      if (!UUID.safeParse(complaintId).success || !parsed.success) {
        return res.status(400).json({ error: 'Provide expectedVersion and summaryNote (min 5 chars).' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const closed = await closeVerifiedComplaint(executor, session.actor, {
          complaintId,
          ...parsed.data
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'complaint',
          entityId: complaintId,
          eventType: 'complaint.closed',
          committedAt: new Date().toISOString(),
          version: closed.complaintVersion
        });
        res.json({ ...closed, syncState: 'confirmed' });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Premature closure blocked|conflict/i.test(msg)) {
        return res.status(409).json({ error: msg, syncState: 'failed' });
      }
      if (/Forbidden/i.test(msg)) return res.status(403).json({ error: msg, syncState: 'failed' });
      next(error);
    }
  });

  router.post('/cases/:complaintId/reopen-dispute', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      const parsed = z
        .object({
          expectedVersion: z.number().int().min(1),
          reason: z.string().trim().min(5).max(2000)
        })
        .strict()
        .safeParse(req.body ?? {});
      if (!UUID.safeParse(complaintId).success || !parsed.success) {
        return res.status(400).json({ error: 'Provide expectedVersion and dispute reason (min 5 chars).' });
      }
      await withPortalSession(req, res, async ({ executor, session }) => {
        const result = await reopenOrDisputeComplaint(executor, session.actor, {
          complaintId,
          ...parsed.data
        });
        deps.realtimeHub.publishCommitted({
          organizationId: session.actor.organizationId,
          entityType: 'complaint',
          entityId: complaintId,
          eventType: 'complaint.reopened_dispute',
          committedAt: new Date().toISOString(),
          version: result.complaintVersion
        });
        res.json({ ...result, syncState: 'confirmed' });
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/Forbidden/i.test(msg)) return res.status(403).json({ error: msg, syncState: 'failed' });
      if (/conflict/i.test(msg)) return res.status(409).json({ error: msg, syncState: 'failed' });
      next(error);
    }
  });

  router.get('/cases/:complaintId/closure-summary', async (req: AuthenticatedRequest, res, next) => {
    try {
      const complaintId = String(req.params.complaintId || '');
      if (!UUID.safeParse(complaintId).success) return res.status(400).json({ error: 'Invalid complaintId.' });
      await withPortalSession(req, res, async ({ executor, session }) => {
        const data = await getCaseClosureSummary(executor, session.actor, complaintId);
        res.json(data);
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
