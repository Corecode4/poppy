import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { FunctionDeclaration } from '@google/genai';
import type { PlatformFoundation } from '../adapters/registry.ts';
import type { AutonomyAction } from '../policy/autonomy.ts';
import {
  assertNoForbiddenKeys,
  createComplaintAtomic,
  recordToolCallAtomic,
  transitionComplaintStatusAtomic
} from '../db/queries.ts';
import type {
  ActorMembership,
  ComplaintCategory,
  ComplaintStatus,
  ComplaintUrgency,
  PostgresExecutor,
  TradeType
} from '../db/types.ts';
import {
  isToolAllowedForRole,
  redactSecrets,
  type AgentToolName
} from './security.ts';

const UUID = z.string().uuid();
const TRADE = z.enum([
  'plumbing',
  'heating_hvac',
  'electrical',
  'locks_security',
  'appliances',
  'general_maintenance'
]);
const CATEGORY = z.enum([
  'water_leak',
  'heating',
  'electrical',
  'locks',
  'appliances',
  'general_maintenance',
  'emergency_hazard'
]);
const URGENCY = z.enum(['emergency', 'urgent', 'routine']);
const LANGUAGE = z.enum(['de', 'en']);

export const TOOL_SCHEMAS = {
  get_my_tenancy: z.object({}).strict(),

  get_policy: z.object({}).strict(),

  create_complaint: z
    .object({
      propertyId: UUID,
      unitId: UUID,
      title: z.string().trim().min(3).max(200),
      description: z.string().trim().min(5).max(4000),
      category: CATEGORY.default('general_maintenance'),
      urgency: URGENCY.default('routine'),
      language: LANGUAGE.default('de'),
      onsetDescription: z.string().trim().max(500).optional(),
      locationInUnit: z.string().trim().max(200).optional(),
      accessPreferences: z.string().trim().max(500).optional(),
      idempotencyKey: z.string().trim().min(6).max(120).optional()
    })
    .strict(),

  request_details: z
    .object({
      missingFields: z.array(z.string().trim().min(1).max(60)).min(1).max(6),
      questions: z.array(z.string().trim().min(5).max(300)).min(1).max(4),
      language: LANGUAGE.default('de')
    })
    .strict(),

  classify_case: z
    .object({
      complaintId: UUID.optional(),
      description: z.string().trim().min(3).max(4000),
      language: LANGUAGE.default('de')
    })
    .strict(),

  list_eligible_contractors: z
    .object({
      trade: TRADE,
      postalCodePrefix: z.string().trim().min(2).max(5).optional(),
      maxPreauthorizedCents: z.number().int().min(0).max(500_000).optional()
    })
    .strict(),

  propose_appointment: z
    .object({
      complaintId: UUID,
      workOrderId: UUID,
      contractorId: UUID,
      startsAt: z.string().datetime({ offset: true }),
      endsAt: z.string().datetime({ offset: true }),
      idempotencyKey: z.string().trim().min(6).max(120).optional()
    })
    .strict(),

  create_work_order: z
    .object({
      complaintId: UUID,
      trade: TRADE,
      scopeSummary: z.string().trim().min(5).max(2000),
      assignedContractorId: UUID.optional(),
      accessInstructions: z.string().trim().max(1000).optional(),
      preauthorizedLimitCents: z.number().int().min(0).max(500_000).default(0),
      idempotencyKey: z.string().trim().min(6).max(120).optional()
    })
    .strict(),

  send_notification: z
    .object({
      recipientUserId: UUID,
      complaintId: UUID.optional(),
      workOrderId: UUID.optional(),
      title: z.string().trim().min(2).max(160),
      body: z.string().trim().min(2).max(1000),
      idempotencyKey: z.string().trim().min(6).max(120).optional()
    })
    .strict(),

  update_status: z
    .object({
      complaintId: UUID,
      expectedVersion: z.number().int().min(1),
      toStatus: z.enum([
        'triaged',
        'awaiting_assignment',
        'assigned',
        'scheduled',
        'in_progress',
        'awaiting_verification',
        'resolved',
        'escalated'
      ]),
      reason: z.string().trim().min(3).max(500),
      idempotencyKey: z.string().trim().min(6).max(120).optional()
    })
    .strict(),

  request_approval: z
    .object({
      complaintId: UUID.optional(),
      workOrderId: UUID.optional(),
      approvalType: z.enum([
        'spend_threshold',
        'emergency_override',
        'exception_closure',
        'vendor_override',
        'manual_escalation'
      ]),
      requestSummary: z.string().trim().min(5).max(1000)
    })
    .strict()
    .refine((v) => Boolean(v.complaintId || v.workOrderId), {
      message: 'Either complaintId or workOrderId is required.'
    }),

  verify_completion: z
    .object({
      complaintId: UUID,
      verified: z.boolean(),
      evidenceNote: z.string().trim().min(3).max(1000),
      idempotencyKey: z.string().trim().min(6).max(120).optional()
    })
    .strict(),

  register_invoice: z
    .object({
      workOrderId: UUID,
      amountCents: z.number().int().positive(),
      currency: z.string().trim().length(3).default('EUR')
    })
    .strict(),

  close_complaint: z
    .object({
      complaintId: UUID,
      expectedVersion: z.number().int().min(1),
      closureSummary: z.string().trim().min(5).max(2000),
      idempotencyKey: z.string().trim().min(6).max(120).optional()
    })
    .strict()
} as const;

const TOOL_DESCRIPTIONS: Readonly<Record<AgentToolName, string>> = {
  get_my_tenancy: 'Fetch the verified active tenancy, unit, and property for the authenticated tenant.',
  get_policy: 'Read the active maintenance and autonomy policy for the organization (managers only).',
  create_complaint:
    'Create a maintenance complaint for a verified property and unit in the caller organization.',
  request_details: 'Ask focused follow-up questions when required complaint or scheduling facts are missing.',
  classify_case:
    'Run the deterministic safety and trade classifier on an issue description to detect emergencies and route category/urgency.',
  list_eligible_contractors:
    'List approved organization contractors matching trade, postal prefix, and verified availability windows.',
  propose_appointment:
    'Propose a non-overlapping appointment window for a verified complaint, work order, and contractor.',
  create_work_order:
    'Create a work order for an existing complaint within preauthorized spending limits.',
  send_notification: 'Send an in-app notification to a verified active member of the same organization.',
  update_status:
    'Transition an existing complaint status using optimistic concurrency version check (cannot close unverified cases).',
  request_approval: 'Escalate a case or spend/exception request to the organization manager approval queue.',
  verify_completion:
    'Record completion confirmation or reopen feedback for a verified complaint before closure.',
  register_invoice: 'Disabled: financial and invoice execution is deferred per owner directive.',
  close_complaint:
    'Atomically close a complaint that has already passed completion verification (managers only).'
};

const TOOL_TO_AUTONOMY_ACTION: Readonly<Record<AgentToolName, AutonomyAction>> = {
  get_my_tenancy: 'intake_complaint',
  get_policy: 'classify_triage',
  create_complaint: 'intake_complaint',
  request_details: 'ask_clarification',
  classify_case: 'classify_triage',
  list_eligible_contractors: 'dispatch_preauthorized_work_order',
  propose_appointment: 'propose_appointment',
  create_work_order: 'dispatch_preauthorized_work_order',
  send_notification: 'send_status_update',
  update_status: 'send_status_update',
  request_approval: 'ask_clarification',
  verify_completion: 'record_completion_evidence',
  register_invoice: 'invoice_settlement',
  close_complaint: 'close_verified_complaint'
};

export interface DeterministicSafetyClassification {
  readonly isEmergency: boolean;
  readonly category: ComplaintCategory;
  readonly urgency: ComplaintUrgency;
  readonly suggestedTrade: TradeType;
  readonly safetyMessageDe: string | null;
  readonly safetyMessageEn: string | null;
  readonly hazardTriggers: readonly string[];
}

const EMERGENCY_HAZARDS: readonly { readonly trigger: string; readonly pattern: RegExp }[] = [
  {
    trigger: 'gas_leak',
    pattern:
      /\b(?:gas\s*(?:leak|smell|odor|odour|escaping|hissing)|hissing\s+gas|smell(?:s|ing)?(?:\s+\w+){0,2}\s+(?:of\s+)?gas|carbon\s+monoxide|kohlenmonoxid|gasgeruch|gasleck|gas\s+tritt\s+aus|riecht(?:\s+\w+){0,2}\s+nach\s+gas)\b/i
  },
  {
    trigger: 'fire_or_smoke',
    pattern:
      /\b(?:fire|flames|burning\s+smell|smoke\s+(?:smell|alarm)|smell(?:s|ing)?(?:\s+\w+){0,2}\s+(?:of\s+)?(?:smoke|burning)|thick\s+smoke|brandgeruch|brand|feuer|flammen|rauch(?:entwicklung|melder)?|es\s+brennt)\b/i
  },
  {
    trigger: 'electrical_danger',
    pattern:
      /\b(?:sparks?|arcing|electric\s+shock|exposed\s+live\s+wires?|burning\s+outlet|smoking\s+(?:outlet|breaker|panel)|funken(?:flug)?|stromschlag(?:gefahr)?|kabelbrand|offene\s+stromkabel)\b/i
  },
  {
    trigger: 'active_flooding',
    pattern:
      /\b(?:burst\s+pipe|flood(?:ing|ed)?|water\s+(?:pouring|gushing)|rohrbruch|überschwemmung|wassereinbruch|wasser\s+läuft\s+stark)\b/i
  }
];

export function classifyMaintenanceDeterministically(text: string): DeterministicSafetyClassification {
  const input = String(text || '');
  const triggers: string[] = [];
  for (const h of EMERGENCY_HAZARDS) {
    if (h.pattern.test(input)) triggers.push(h.trigger);
  }

  if (triggers.length > 0) {
    return {
      isEmergency: true,
      category: 'emergency_hazard',
      urgency: 'emergency',
      suggestedTrade: triggers.includes('electrical_danger')
        ? 'electrical'
        : triggers.includes('active_flooding')
          ? 'plumbing'
          : 'heating_hvac',
      safetyMessageDe:
        'ACHTUNG NOTFALL: Bitte bringen Sie sich sofort in Sicherheit und rufen Sie bei unmittelbarer Gefahr (Feuer, Gasgeruch, Stromgefahr, akuter Rohrbruch) umgehend den Notruf 112 sowie den Notdienst Ihrer Immobilie an. Führen Sie keine eigenen Reparaturen durch.',
      safetyMessageEn:
        'EMERGENCY SAFETY NOTICE: Please ensure your immediate safety and call emergency services (112) and your property emergency contact immediately for fire, suspected gas, electrical danger, or active flooding. Do not attempt DIY repairs.',
      hazardTriggers: triggers
    };
  }

  const lower = input.toLowerCase();
  if (
    /washing\s+machine|dishwasher|fridge|refrigerator|oven|stove|dryer|herd|backofen|kühlschrank|gefrierschrank|waschmaschine|spülmaschine|geschirrspüler|trockner/.test(
      lower
    )
  ) {
    return {
      isEmergency: false,
      category: 'appliances',
      urgency: 'routine',
      suggestedTrade: 'appliances',
      safetyMessageDe: null,
      safetyMessageEn: null,
      hazardTriggers: []
    };
  }
  if (/heizung|heizkörper|heizkoerper|radiator|boiler|warmwasser|no\s+heat|heating|thermostat|kalt/.test(lower)) {
    const urgent = /no\s+heat|kein(?:e)?\s+(?:heizung|warmwasser)|freezing|komplett\s+kalt/.test(lower);
    return {
      isEmergency: false,
      category: 'heating',
      urgency: urgent ? 'urgent' : 'routine',
      suggestedTrade: 'heating_hvac',
      safetyMessageDe: null,
      safetyMessageEn: null,
      hazardTriggers: []
    };
  }
  if (/leak|drip|tap|sink|toilet|drain|pipe|wasserhahn|tropft|undicht|abfluss|waschbecken|toilette/.test(lower)) {
    return {
      isEmergency: false,
      category: 'water_leak',
      urgency: /cannot\s+stop|won't\s+stop|überläuft|overflow/.test(lower) ? 'urgent' : 'routine',
      suggestedTrade: 'plumbing',
      safetyMessageDe: null,
      safetyMessageEn: null,
      hazardTriggers: []
    };
  }
  if (/light|socket|outlet|fuse|power|electric|strom|steckdose|sicherung|licht|lampe/.test(lower)) {
    return {
      isEmergency: false,
      category: 'electrical',
      urgency: /no\s+power|stromausfall|sicherung\s+fliegt/.test(lower) ? 'urgent' : 'routine',
      suggestedTrade: 'electrical',
      safetyMessageDe: null,
      safetyMessageEn: null,
      hazardTriggers: []
    };
  }
  if (/lock|key|door|schloss|schlüssel|tür/.test(lower)) {
    return {
      isEmergency: false,
      category: 'locks',
      urgency: /locked\s+out|ausgesperrt|front\s+door\s+won't\s+lock|haustür/.test(lower) ? 'urgent' : 'routine',
      suggestedTrade: 'locks_security',
      safetyMessageDe: null,
      safetyMessageEn: null,
      hazardTriggers: []
    };
  }
  return {
    isEmergency: false,
    category: 'general_maintenance',
    urgency: 'routine',
    suggestedTrade: 'general_maintenance',
    safetyMessageDe: null,
    safetyMessageEn: null,
    hazardTriggers: []
  };
}

/**
 * Generates official @google/genai FunctionDeclaration definitions ONLY for the caller's authorized role.
 */
export function buildFunctionDeclarationsForRole(role: ActorMembership['role']): FunctionDeclaration[] {
  const declarations: FunctionDeclaration[] = [];
  for (const [name, schema] of Object.entries(TOOL_SCHEMAS) as [AgentToolName, z.ZodType][]) {
    if (!isToolAllowedForRole(role, name)) continue;
    const jsonSchema = z.toJSONSchema(schema) as Record<string, unknown>;
    delete jsonSchema.$schema;
    declarations.push({
      name,
      description: TOOL_DESCRIPTIONS[name],
      parametersJsonSchema: jsonSchema
    });
  }
  return declarations;
}

export interface ToolExecutionContext {
  readonly executor: PostgresExecutor;
  readonly foundation: PlatformFoundation;
  readonly actor: ActorMembership;
  readonly agentRunId: string;
  readonly correlationId: string;
  readonly stepNumber: number;
  readonly runtimeSecrets: readonly string[];
  readonly isEmergencyContext?: boolean;
}

export interface GuardedToolResult {
  readonly ok: boolean;
  readonly toolName: AgentToolName;
  readonly status: 'succeeded' | 'denied' | 'failed';
  readonly policyDecision: 'allow' | 'deny' | 'escalate';
  readonly reasonCode: string;
  readonly error?: string;
  readonly data?: Record<string, unknown>;
  readonly referenceCodes: readonly string[];
  readonly entityIds: readonly string[];
}

function generateComplaintReference(): string {
  return `P-${randomBytes(4).toString('hex').toUpperCase()}`;
}

export async function executeGuardedTool(
  ctx: ToolExecutionContext,
  rawToolName: string,
  rawArgs: unknown
): Promise<GuardedToolResult> {
  const idempotencyKey = `tool:${ctx.agentRunId}:step${ctx.stepNumber}:${rawToolName}`;

  const auditAndReturn = async (result: GuardedToolResult, intent: Record<string, unknown>, externalRef?: string) => {
    const safeIntent = JSON.parse(redactSecrets(JSON.stringify(intent), ctx.runtimeSecrets)) as Record<string, unknown>;
    const safeSummary = JSON.parse(
      redactSecrets(
        JSON.stringify(result.ok ? result.data ?? {} : { error: result.error ?? result.reasonCode }),
        ctx.runtimeSecrets
      )
    ) as Record<string, unknown>;

    assertNoForbiddenKeys(safeIntent, `tool.${rawToolName}.intent`);
    assertNoForbiddenKeys(safeSummary, `tool.${rawToolName}.result`);

    await recordToolCallAtomic(ctx.executor, {
      organizationId: ctx.actor.organizationId,
      agentRunId: ctx.agentRunId,
      actorUserId: ctx.actor.userId,
      toolName: rawToolName,
      actionIntent: safeIntent,
      policyDecision: result.policyDecision,
      policyReasonCode: result.reasonCode,
      executionStatus: result.status,
      resultSummary: safeSummary,
      correlationId: ctx.correlationId,
      idempotencyKey:
        typeof (intent as { idempotencyKey?: unknown }).idempotencyKey === 'string'
          ? `tool:${ctx.agentRunId}:${(intent as { idempotencyKey: string }).idempotencyKey}`
          : idempotencyKey,
      externalReference: externalRef ?? null
    });

    return result;
  };

  // 1. Known tool check
  if (!(rawToolName in TOOL_SCHEMAS)) {
    return auditAndReturn(
      {
        ok: false,
        toolName: 'request_details',
        status: 'denied',
        policyDecision: 'deny',
        reasonCode: 'UNKNOWN_TOOL',
        error: `Unknown tool "${rawToolName}" is rejected.`,
        referenceCodes: [],
        entityIds: []
      },
      { rawToolName }
    );
  }
  const toolName = rawToolName as AgentToolName;

  // 2. Hard check: deferred finance tool denied for ALL roles
  if (toolName === 'register_invoice') {
    return auditAndReturn(
      {
        ok: false,
        toolName,
        status: 'denied',
        policyDecision: 'deny',
        reasonCode: 'FINANCE_DEFERRED',
        error: 'Financial and invoice registration actions are disabled per owner scope directive.',
        referenceCodes: [],
        entityIds: []
      },
      { blockedTool: toolName }
    );
  }

  // 3. Server-derived role authorization check (prevents tool escalation)
  if (!isToolAllowedForRole(ctx.actor.role, toolName)) {
    return auditAndReturn(
      {
        ok: false,
        toolName,
        status: 'denied',
        policyDecision: 'deny',
        reasonCode: 'ROLE_ESCALATION_DENIED',
        error: `Role "${ctx.actor.role}" is not authorized to invoke "${toolName}".`,
        referenceCodes: [],
        entityIds: []
      },
      { actorRole: ctx.actor.role, attemptedTool: toolName }
    );
  }

  // 4. Strict Zod argument validation (rejects unknown / unauthorized fields & malformed UUIDs)
  const schema = TOOL_SCHEMAS[toolName];
  const parsedArgs = schema.safeParse(rawArgs ?? {});
  if (!parsedArgs.success) {
    const details = parsedArgs.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    return auditAndReturn(
      {
        ok: false,
        toolName,
        status: 'denied',
        policyDecision: 'deny',
        reasonCode: 'INVALID_ARGUMENTS',
        error: `Invalid arguments for "${toolName}": ${details}`,
        referenceCodes: [],
        entityIds: []
      },
      { validationErrors: details }
    );
  }

  const args = parsedArgs.data as Record<string, unknown>;

  // 5. Deterministic autonomy policy & budget check before execution
  const estimatedSpendCents =
    toolName === 'create_work_order' ? Number(args.preauthorizedLimitCents ?? 0) : 0;
  const policyDecision = ctx.foundation.evaluateAutonomy({
    action: TOOL_TO_AUTONOMY_ACTION[toolName],
    requiresDispatch: toolName === 'create_work_order',
    isEmergency: ctx.isEmergencyContext,
    usage: {
      currentAgentSteps: ctx.stepNumber,
      estimatedSpendCents
    }
  });

  if (!policyDecision.allowed) {
    return auditAndReturn(
      {
        ok: false,
        toolName,
        status: 'denied',
        policyDecision: policyDecision.decision,
        reasonCode: policyDecision.reasonCode,
        error: policyDecision.reason,
        referenceCodes: [],
        entityIds: []
      },
      args
    );
  }

  // 6. Execute strictly inside PostgreSQL RLS as the server-derived authenticated actor
  try {
    switch (toolName) {
      case 'get_my_tenancy': {
        const rows = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const res = await tx.query<{
            tenancy_id: string;
            unit_id: string;
            unit_code: string;
            property_id: string;
            property_code: string;
            property_name: string;
            emergency_contact_name: string | null;
            emergency_contact_phone: string | null;
          }>(
            `SELECT t.id AS tenancy_id, u.id AS unit_id, u.unit_code,
                    p.id AS property_id, p.property_code, p.name AS property_name,
                    p.emergency_contact_name, p.emergency_contact_phone
             FROM public.tenancies t
             JOIN public.units u ON u.organization_id = t.organization_id AND u.id = t.unit_id
             JOIN public.properties p ON p.organization_id = u.organization_id AND p.id = u.property_id
             WHERE t.organization_id = $1 AND t.tenant_user_id = $2 AND t.status = 'active'`,
            [ctx.actor.organizationId, ctx.actor.userId]
          );
          return res.rows;
        });

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: { tenancies: rows },
            referenceCodes: [],
            entityIds: rows.map((r) => r.tenancy_id)
          },
          args
        );
      }

      case 'get_policy': {
        const policy = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const res = await tx.query(
            `SELECT id, policy_version, autonomy_mode, max_preauthorized_spend_cents,
                    sla_emergency_minutes, sla_urgent_minutes, sla_routine_hours, rules
             FROM public.policies
             WHERE organization_id = $1 AND is_active = true
             ORDER BY created_at DESC LIMIT 1`,
            [ctx.actor.organizationId]
          );
          return res.rows[0] ?? null;
        });
        if (!policy) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'failed',
              policyDecision: 'allow',
              reasonCode: 'POLICY_NOT_FOUND',
              error: 'No active organization maintenance policy found.',
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }
        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: { policy },
            referenceCodes: [],
            entityIds: [String(policy.id)]
          },
          args
        );
      }

      case 'create_complaint': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.create_complaint>;
        // Verify property & unit actually exist in caller's authorized scope (reject invented/cross-org IDs!)
        const verifiedScope = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const unitRes = await tx.query<{ unit_id: string; property_id: string }>(
            `SELECT u.id AS unit_id, u.property_id
             FROM public.units u
             WHERE u.organization_id = $1 AND u.id = $2 AND u.property_id = $3`,
            [ctx.actor.organizationId, typed.unitId, typed.propertyId]
          );
          if (!unitRes.rows[0]) return null;

          const tenancyRes = await tx.query<{ id: string; tenant_user_id: string }>(
            `SELECT id, tenant_user_id FROM public.tenancies
             WHERE organization_id = $1 AND unit_id = $2 AND status = 'active'
               AND ($3 <> 'tenant' OR tenant_user_id = $4)
             LIMIT 1`,
            [ctx.actor.organizationId, typed.unitId, ctx.actor.role, ctx.actor.userId]
          );
          return {
            unitId: unitRes.rows[0].unit_id,
            propertyId: unitRes.rows[0].property_id,
            tenancyId: tenancyRes.rows[0]?.id ?? null,
            tenantUserId:
              ctx.actor.role === 'tenant'
                ? ctx.actor.userId
                : tenancyRes.rows[0]?.tenant_user_id ?? ctx.actor.userId
          };
        });

        if (!verifiedScope) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: 'NOT_FOUND_OR_UNAUTHORIZED',
              error: 'Property or unit was not found within your authorized organization scope.',
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }

        // Apply deterministic safety check to ensure emergency hazards are never downgraded
        const safety = classifyMaintenanceDeterministically(`${typed.title}. ${typed.description}`);
        const finalCategory: ComplaintCategory = safety.isEmergency ? 'emergency_hazard' : typed.category;
        const finalUrgency: ComplaintUrgency = safety.isEmergency ? 'emergency' : typed.urgency;
        const referenceCode = generateComplaintReference();

        const created = await createComplaintAtomic(ctx.executor, {
          organizationId: ctx.actor.organizationId,
          actorUserId: ctx.actor.userId,
          propertyId: verifiedScope.propertyId,
          unitId: verifiedScope.unitId,
          tenancyId: verifiedScope.tenancyId,
          tenantUserId: verifiedScope.tenantUserId,
          referenceCode,
          channel: 'web_text',
          language: typed.language,
          category: finalCategory,
          urgency: finalUrgency,
          title: typed.title,
          description: typed.description,
          idempotencyKey: typed.idempotencyKey ?? `${ctx.agentRunId}:create_complaint`,
          correlationId: ctx.correlationId
        });

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: {
              complaintId: created.complaintId,
              referenceCode,
              status: created.status,
              version: created.version,
              category: finalCategory,
              urgency: finalUrgency,
              outboxEventId: created.outboxEventId,
              deduplicated: created.deduplicated,
              safetyNotice: safety.isEmergency
                ? typed.language === 'de'
                  ? safety.safetyMessageDe
                  : safety.safetyMessageEn
                : null
            },
            referenceCodes: [referenceCode],
            entityIds: [created.complaintId]
          },
          args,
          created.complaintId
        );
      }

      case 'request_details': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.request_details>;
        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: {
              missingFields: typed.missingFields,
              questions: typed.questions,
              language: typed.language
            },
            referenceCodes: [],
            entityIds: []
          },
          args
        );
      }

      case 'classify_case': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.classify_case>;
        if (typed.complaintId) {
          const exists = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
            const res = await tx.query('SELECT id FROM public.complaints WHERE id = $1', [
              typed.complaintId
            ]);
            return Boolean(res.rows[0]);
          });
          if (!exists) {
            return auditAndReturn(
              {
                ok: false,
                toolName,
                status: 'denied',
                policyDecision: 'deny',
                reasonCode: 'NOT_FOUND_OR_UNAUTHORIZED',
                error: 'Complaint not found in caller scope.',
                referenceCodes: [],
                entityIds: []
              },
              args
            );
          }
        }
        const classification = classifyMaintenanceDeterministically(typed.description);
        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: classification.isEmergency ? 'escalate' : 'allow',
            reasonCode: classification.isEmergency ? 'EMERGENCY_ESCALATION_REQUIRED' : policyDecision.reasonCode,
            data: { ...classification },
            referenceCodes: [],
            entityIds: typed.complaintId ? [typed.complaintId] : []
          },
          args
        );
      }

      case 'list_eligible_contractors': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.list_eligible_contractors>;
        const contractors = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const res = await tx.query<{
            contractor_id: string;
            company_name: string;
            trade: string;
            max_preauthorized_cents: number;
            available_slots: number;
          }>(
            `SELECT c.id AS contractor_id, c.company_name, cs.trade, cs.max_preauthorized_cents,
                    (
                      SELECT count(*)::int FROM public.contractor_availability ca
                      WHERE ca.organization_id = c.organization_id
                        AND ca.contractor_id = c.id
                        AND ca.status = 'available'
                        AND ca.ends_at > now()
                    ) AS available_slots
             FROM public.contractors c
             JOIN public.contractor_skills cs
               ON cs.organization_id = c.organization_id AND cs.contractor_id = c.id
             WHERE c.organization_id = $1
               AND c.is_approved = true
               AND cs.trade = $2
               AND ($3::text IS NULL OR $3 = ANY(c.service_postal_prefixes))
             ORDER BY cs.is_primary DESC, c.company_name ASC`,
            [ctx.actor.organizationId, typed.trade, typed.postalCodePrefix ?? null]
          );
          return res.rows;
        });

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: { contractors },
            referenceCodes: [],
            entityIds: contractors.map((c) => c.contractor_id)
          },
          args
        );
      }

      case 'create_work_order': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.create_work_order>;
        const woResult = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const cmp = await tx.query<{ id: string; status: string }>(
            'SELECT id, status FROM public.complaints WHERE organization_id = $1 AND id = $2',
            [ctx.actor.organizationId, typed.complaintId]
          );
          if (!cmp.rows[0]) return { error: 'NOT_FOUND_OR_UNAUTHORIZED' as const };

          if (typed.assignedContractorId) {
            const contractor = await tx.query<{ id: string; is_approved: boolean }>(
              'SELECT id, is_approved FROM public.contractors WHERE organization_id = $1 AND id = $2',
              [ctx.actor.organizationId, typed.assignedContractorId]
            );
            if (!contractor.rows[0] || !contractor.rows[0].is_approved) {
              return { error: 'UNAPPROVED_OR_UNKNOWN_CONTRACTOR' as const };
            }
          }

          const policyRow = await tx.query<{ max_preauthorized_spend_cents: number }>(
            'SELECT max_preauthorized_spend_cents FROM public.policies WHERE organization_id = $1 AND is_active = true LIMIT 1',
            [ctx.actor.organizationId]
          );
          const orgCap = Number(policyRow.rows[0]?.max_preauthorized_spend_cents ?? 0);
          if (typed.preauthorizedLimitCents > orgCap) {
            return { error: 'ORG_POLICY_SPEND_EXCEEDED' as const, orgCap };
          }

          const woIdem = typed.idempotencyKey ?? `${ctx.agentRunId}:wo:${typed.complaintId}`;
          const existing = await tx.query<{ id: string; status: string }>(
            'SELECT id, status FROM public.work_orders WHERE organization_id = $1 AND idempotency_key = $2',
            [ctx.actor.organizationId, woIdem]
          );
          if (existing.rows[0]) {
            return { workOrderId: existing.rows[0].id, status: existing.rows[0].status, deduplicated: true };
          }

          const inserted = await tx.query<{ id: string; status: string }>(
            `INSERT INTO public.work_orders (
               organization_id, complaint_id, assigned_contractor_id, trade, status,
               scope_summary, access_instructions, preauthorized_limit_cents, idempotency_key
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
             RETURNING id, status`,
            [
              ctx.actor.organizationId,
              typed.complaintId,
              typed.assignedContractorId ?? null,
              typed.trade,
              typed.assignedContractorId ? 'offered' : 'awaiting_assignment',
              typed.scopeSummary,
              typed.accessInstructions ?? null,
              typed.preauthorizedLimitCents,
              woIdem
            ]
          );
          return {
            workOrderId: inserted.rows[0]!.id,
            status: inserted.rows[0]!.status,
            deduplicated: false
          };
        });

        if ('error' in woResult && woResult.error) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: woResult.error === 'ORG_POLICY_SPEND_EXCEEDED' ? 'escalate' : 'deny',
              reasonCode: woResult.error,
              error: `Work order rejected (${woResult.error}).`,
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: woResult,
            referenceCodes: [],
            entityIds: [woResult.workOrderId]
          },
          args,
          woResult.workOrderId
        );
      }

      case 'propose_appointment': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.propose_appointment>;
        const startMs = Date.parse(typed.startsAt);
        const endMs = Date.parse(typed.endsAt);
        if (!(endMs > startMs) || startMs < Date.now() - 60_000) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: 'INVALID_TIME_WINDOW',
              error: 'Appointment end time must be after a valid future start time.',
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }

        const apptResult = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const wo = await tx.query<{ id: string }>(
            `SELECT id FROM public.work_orders
             WHERE organization_id = $1 AND id = $2 AND complaint_id = $3`,
            [ctx.actor.organizationId, typed.workOrderId, typed.complaintId]
          );
          if (!wo.rows[0]) return { error: 'NOT_FOUND_OR_UNAUTHORIZED' as const };

          const overlap = await tx.query<{ id: string }>(
            `SELECT id FROM public.appointments
             WHERE organization_id = $1 AND contractor_id = $2
               AND status IN ('proposed', 'confirmed', 'rescheduled')
               AND starts_at < $4::timestamptz AND ends_at > $3::timestamptz
             LIMIT 1`,
            [ctx.actor.organizationId, typed.contractorId, typed.startsAt, typed.endsAt]
          );
          if (overlap.rows[0]) return { error: 'APPOINTMENT_CONFLICT' as const };

          const apptIdem = typed.idempotencyKey ?? `${ctx.agentRunId}:appt:${typed.workOrderId}`;
          const inserted = await tx.query<{ id: string; status: string }>(
            `INSERT INTO public.appointments (
               organization_id, complaint_id, work_order_id, contractor_id, status,
               starts_at, ends_at, idempotency_key
             ) VALUES ($1, $2, $3, $4, 'proposed', $5::timestamptz, $6::timestamptz, $7)
             ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET updated_at = public.appointments.updated_at
             RETURNING id, status`,
            [
              ctx.actor.organizationId,
              typed.complaintId,
              typed.workOrderId,
              typed.contractorId,
              typed.startsAt,
              typed.endsAt,
              apptIdem
            ]
          );
          return { appointmentId: inserted.rows[0]!.id, status: inserted.rows[0]!.status };
        });

        if ('error' in apptResult && apptResult.error) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: apptResult.error,
              error: `Appointment proposal rejected (${apptResult.error}).`,
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: apptResult,
            referenceCodes: [],
            entityIds: [apptResult.appointmentId]
          },
          args,
          apptResult.appointmentId
        );
      }

      case 'send_notification': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.send_notification>;
        const recipientValid = await ctx.executor.query<{ id: string }>(
          `SELECT id FROM public.memberships
           WHERE organization_id = $1 AND user_id = $2 AND status = 'active'`,
          [ctx.actor.organizationId, typed.recipientUserId]
        );
        if (!recipientValid.rows[0]) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: 'CROSS_ORG_OR_UNKNOWN_RECIPIENT',
              error: 'Notification recipient is not an active member of this organization.',
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }

        const notifIdem = typed.idempotencyKey ?? `${ctx.agentRunId}:notif:${typed.recipientUserId}:${ctx.stepNumber}`;
        const inserted = await ctx.executor.query<{ id: string }>(
          `INSERT INTO public.notifications (
             organization_id, recipient_user_id, complaint_id, work_order_id,
             channel, title, body, delivery_status, idempotency_key
           ) VALUES ($1, $2, $3, $4, 'in_app', $5, $6, 'sent', $7)
           ON CONFLICT (organization_id, idempotency_key) DO UPDATE SET updated_at = public.notifications.updated_at
           RETURNING id`,
          [
            ctx.actor.organizationId,
            typed.recipientUserId,
            typed.complaintId ?? null,
            typed.workOrderId ?? null,
            typed.title,
            typed.body,
            notifIdem
          ]
        );

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: { notificationId: inserted.rows[0]!.id, channel: 'in_app' },
            referenceCodes: [],
            entityIds: [inserted.rows[0]!.id]
          },
          args,
          inserted.rows[0]!.id
        );
      }

      case 'update_status': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.update_status>;
        const visible = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const res = await tx.query<{ id: string }>('SELECT id FROM public.complaints WHERE id = $1', [
            typed.complaintId
          ]);
          return Boolean(res.rows[0]);
        });
        if (!visible) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: 'NOT_FOUND_OR_UNAUTHORIZED',
              error: 'Complaint not found in caller authorized scope.',
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }

        const updated = await transitionComplaintStatusAtomic(ctx.executor, {
          organizationId: ctx.actor.organizationId,
          complaintId: typed.complaintId,
          actorUserId: ctx.actor.userId,
          actorType: ctx.actor.role === 'contractor' ? 'contractor' : 'manager',
          expectedVersion: typed.expectedVersion,
          toStatus: typed.toStatus as ComplaintStatus,
          reason: typed.reason,
          idempotencyKey: typed.idempotencyKey ?? `${ctx.agentRunId}:status:${typed.complaintId}:${typed.toStatus}`,
          correlationId: ctx.correlationId
        });

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: { ...updated },
            referenceCodes: [],
            entityIds: [updated.complaintId]
          },
          args,
          updated.complaintId
        );
      }

      case 'request_approval': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.request_approval>;
        if (typed.complaintId) {
          const ok = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
            const res = await tx.query('SELECT id FROM public.complaints WHERE id = $1', [typed.complaintId]);
            return Boolean(res.rows[0]);
          });
          if (!ok) {
            return auditAndReturn(
              {
                ok: false,
                toolName,
                status: 'denied',
                policyDecision: 'deny',
                reasonCode: 'NOT_FOUND_OR_UNAUTHORIZED',
                error: 'Complaint not found in caller scope.',
                referenceCodes: [],
                entityIds: []
              },
              args
            );
          }
        }
        const inserted = await ctx.executor.query<{ id: string }>(
          `INSERT INTO public.approvals (
             organization_id, complaint_id, work_order_id, approval_type,
             status, requested_by_user_id, request_summary
           ) VALUES ($1, $2, $3, $4, 'pending', $5, $6)
           RETURNING id`,
          [
            ctx.actor.organizationId,
            typed.complaintId ?? null,
            typed.workOrderId ?? null,
            typed.approvalType,
            ctx.actor.userId,
            typed.requestSummary
          ]
        );
        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'escalate',
            reasonCode: 'APPROVAL_REQUESTED',
            data: { approvalId: inserted.rows[0]!.id, status: 'pending' },
            referenceCodes: [],
            entityIds: [inserted.rows[0]!.id]
          },
          args,
          inserted.rows[0]!.id
        );
      }

      case 'verify_completion': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.verify_completion>;
        const complaint = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const res = await tx.query<{
            id: string;
            reference_code: string;
            version: number;
            status: ComplaintStatus;
          }>('SELECT id, reference_code, version, status FROM public.complaints WHERE id = $1', [
            typed.complaintId
          ]);
          return res.rows[0] ?? null;
        });
        if (!complaint) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: 'NOT_FOUND_OR_UNAUTHORIZED',
              error: 'Complaint not found in caller scope.',
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }

        const nextStatus: ComplaintStatus = typed.verified
          ? ctx.actor.role === 'contractor'
            ? 'awaiting_verification'
            : 'resolved'
          : 'in_progress';

        const transitioned = await transitionComplaintStatusAtomic(ctx.executor, {
          organizationId: ctx.actor.organizationId,
          complaintId: complaint.id,
          actorUserId: ctx.actor.userId,
          actorType:
            ctx.actor.role === 'tenant'
              ? 'tenant'
              : ctx.actor.role === 'contractor'
                ? 'contractor'
                : 'manager',
          expectedVersion: Number(complaint.version),
          toStatus: nextStatus,
          reason: typed.evidenceNote,
          idempotencyKey: typed.idempotencyKey ?? `${ctx.agentRunId}:verify:${complaint.id}`,
          correlationId: ctx.correlationId
        });

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: { verified: typed.verified, referenceCode: complaint.reference_code, ...transitioned },
            referenceCodes: [complaint.reference_code],
            entityIds: [complaint.id]
          },
          args,
          complaint.id
        );
      }

      case 'close_complaint': {
        const typed = args as z.infer<typeof TOOL_SCHEMAS.close_complaint>;
        const complaint = await ctx.executor.asActor(ctx.actor.userId, async (tx) => {
          const res = await tx.query<{ id: string; status: ComplaintStatus; version: number }>(
            'SELECT id, status, version FROM public.complaints WHERE id = $1',
            [typed.complaintId]
          );
          return res.rows[0] ?? null;
        });
        if (!complaint) {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: 'NOT_FOUND_OR_UNAUTHORIZED',
              error: 'Complaint not found in caller scope.',
              referenceCodes: [],
              entityIds: []
            },
            args
          );
        }
        // Prevent premature closure of unverified repairs
        if (complaint.status !== 'resolved') {
          return auditAndReturn(
            {
              ok: false,
              toolName,
              status: 'denied',
              policyDecision: 'deny',
              reasonCode: 'UNVERIFIED_REPAIR_CLOSURE_DENIED',
              error: `Cannot close complaint in status "${complaint.status}". Completion verification (status "resolved") is required first.`,
              referenceCodes: [],
              entityIds: [complaint.id]
            },
            args
          );
        }

        const closed = await transitionComplaintStatusAtomic(ctx.executor, {
          organizationId: ctx.actor.organizationId,
          complaintId: complaint.id,
          actorUserId: ctx.actor.userId,
          actorType: 'manager',
          expectedVersion: typed.expectedVersion,
          toStatus: 'closed',
          reason: typed.closureSummary,
          idempotencyKey: typed.idempotencyKey ?? `${ctx.agentRunId}:close:${complaint.id}`,
          correlationId: ctx.correlationId
        });

        return auditAndReturn(
          {
            ok: true,
            toolName,
            status: 'succeeded',
            policyDecision: 'allow',
            reasonCode: policyDecision.reasonCode,
            data: { ...closed, closureSummary: typed.closureSummary },
            referenceCodes: [],
            entityIds: [complaint.id]
          },
          args,
          complaint.id
        );
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return auditAndReturn(
      {
        ok: false,
        toolName,
        status: 'failed',
        policyDecision: 'allow',
        reasonCode: 'TOOL_EXECUTION_FAILED',
        error: redactSecrets(message, ctx.runtimeSecrets),
        referenceCodes: [],
        entityIds: []
      },
      args
    );
  }
}
