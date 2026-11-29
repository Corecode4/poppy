import type { PostgresExecutor, QueryResultRow, TradeType } from '../db/types.ts';

export interface VerifiedAvailabilitySlot {
  readonly slotId: string;
  readonly startsAt: string;
  readonly endsAt: string;
  readonly withinSla: boolean;
}

export interface EligibleContractorCandidate {
  readonly contractorId: string;
  readonly contractorUserId: string;
  readonly companyName: string;
  readonly trade: TradeType;
  readonly isPrimarySkill: boolean;
  readonly maxPreauthorizedCents: number;
  readonly insuranceVerifiedUntil: string | null;
  readonly qualificationMetadata: Record<string, unknown>;
  readonly activeWorkOrdersCount: number;
  readonly nextVerifiedSlot: VerifiedAvailabilitySlot;
  readonly allVerifiedSlots: readonly VerifiedAvailabilitySlot[];
}

export interface RejectedContractorCandidate {
  readonly contractorId: string;
  readonly companyName: string;
  readonly reasonCode:
    | 'unapproved'
    | 'inactive_membership'
    | 'missing_trade'
    | 'out_of_service_area'
    | 'insurance_expired'
    | 'insurance_unverified'
    | 'missing_qualification'
    | 'budget_exceeded'
    | 'no_verified_availability';
  readonly detail: string;
}

export interface ContractorSelectionResult {
  readonly organizationId: string;
  readonly complaintId: string;
  readonly trade: TradeType;
  readonly postalCode: string;
  readonly slaDueAt: string | null;
  readonly policyMaxPreauthorizedCents: number;
  readonly requestedPreauthorizedCents: number;
  readonly budgetExceeded: boolean;
  readonly candidates: readonly EligibleContractorCandidate[];
  readonly rejected: readonly RejectedContractorCandidate[];
}

interface ContractorQueryRow extends QueryResultRow {
  readonly contractor_id: string;
  readonly contractor_user_id: string;
  readonly company_name: string;
  readonly is_approved: boolean;
  readonly service_postal_prefixes: readonly string[];
  readonly insurance_verified_until: string | null;
  readonly qualification_metadata: Record<string, unknown> | null;
  readonly membership_active: boolean;
  readonly has_trade: boolean;
  readonly is_primary_skill: boolean | null;
  readonly skill_max_preauth_cents: number | null;
  readonly active_work_orders_count: number;
}

interface AvailabilityQueryRow extends QueryResultRow {
  readonly id: string;
  readonly contractor_id: string;
  readonly starts_at: string;
  readonly ends_at: string;
}

const REGULATED_TRADES = new Set<TradeType>(['electrical', 'heating_hvac', 'plumbing']);

function matchesPostalPrefix(postalCode: string, prefixes: readonly string[]): boolean {
  const cleanPostal = postalCode.trim();
  if (!prefixes || prefixes.length === 0) return false;
  return prefixes.some((prefix) => {
    const cleanPrefix = String(prefix || '').trim();
    return cleanPrefix.length > 0 && cleanPostal.startsWith(cleanPrefix);
  });
}

function hasRequiredQualifications(
  metadata: Record<string, unknown>,
  required: readonly string[]
): boolean {
  if (required.length === 0) return true;
  const certsRaw = metadata.certifications;
  const certs = Array.isArray(certsRaw) ? certsRaw.map((v) => String(v).toLowerCase()) : [];
  return required.every(
    (req) =>
      certs.includes(req.toLowerCase()) ||
      metadata[req] === true ||
      String(metadata[req] ?? '').trim().length > 0
  );
}

/**
 * Selects and ranks approved organization contractors strictly from verified DB state:
 * - Approved vendor list & active contractor membership
 * - Matching trade skill & property postal service area
 * - Valid insurance & required qualification metadata (where configured/regulated)
 * - Within organization policy & contractor preauthorized budget limits
 * - Verified non-overlapping future availability slots (NEVER invents availability)
 */
export async function selectEligibleContractorsForComplaint(
  executor: PostgresExecutor,
  params: {
    readonly organizationId: string;
    readonly complaintId: string;
    readonly trade: TradeType;
    readonly requestedPreauthorizedCents?: number;
    readonly excludeContractorIds?: readonly string[];
    readonly now?: Date;
  }
): Promise<ContractorSelectionResult> {
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();
  const requestedPreauth = Math.max(0, Math.trunc(params.requestedPreauthorizedCents ?? 0));
  const excluded = new Set(params.excludeContractorIds ?? []);

  // Load complaint + property postal code + active org policy
  const ctxRes = await executor.query<{
    postal_code: string;
    sla_due_at: string | null;
    max_preauthorized_spend_cents: number | null;
    policy_rules: Record<string, unknown> | null;
  }>(
    `SELECT p.postal_code, c.sla_due_at, pol.max_preauthorized_spend_cents, pol.rules AS policy_rules
     FROM public.complaints c
     JOIN public.properties p
       ON p.organization_id = c.organization_id AND p.id = c.property_id
     LEFT JOIN LATERAL (
       SELECT max_preauthorized_spend_cents, rules
       FROM public.policies
       WHERE organization_id = c.organization_id AND is_active = true
       ORDER BY created_at DESC
       LIMIT 1
     ) pol ON true
     WHERE c.organization_id = $1::uuid AND c.id = $2::uuid`,
    [params.organizationId, params.complaintId]
  );

  const ctx = ctxRes.rows[0];
  if (!ctx) {
    throw new Error(`Complaint ${params.complaintId} not found in organization ${params.organizationId}.`);
  }

  const policyMaxPreauthCents = Number(ctx.max_preauthorized_spend_cents ?? 0);
  const policyRules = (ctx.policy_rules ?? {}) as Record<string, unknown>;
  const requireVerifiedInsurance = Boolean(policyRules.requireVerifiedInsurance);
  const requiredQualificationsMap = (policyRules.requiredQualifications ?? {}) as Record<string, unknown>;
  const requiredQualificationsForTrade = Array.isArray(requiredQualificationsMap[params.trade])
    ? (requiredQualificationsMap[params.trade] as unknown[]).map((q) => String(q))
    : [];

  const budgetExceeded = requestedPreauth > policyMaxPreauthCents;

  const contractorsRes = await executor.query<ContractorQueryRow>(
    `SELECT
       c.id AS contractor_id,
       c.user_id AS contractor_user_id,
       c.company_name,
       c.is_approved,
       c.service_postal_prefixes,
       c.insurance_verified_until,
       c.qualification_metadata,
       EXISTS (
         SELECT 1 FROM public.memberships m
         JOIN public.profiles pr ON pr.id = m.user_id
         WHERE m.organization_id = c.organization_id
           AND m.user_id = c.user_id
           AND m.role = 'contractor'
           AND m.status = 'active'
           AND pr.is_active = true
       ) AS membership_active,
       (cs.id IS NOT NULL) AS has_trade,
       cs.is_primary AS is_primary_skill,
       cs.max_preauthorized_cents AS skill_max_preauth_cents,
       (
         SELECT count(*)::integer
         FROM public.work_orders wo
         WHERE wo.organization_id = c.organization_id
           AND wo.assigned_contractor_id = c.id
           AND wo.status IN ('accepted', 'scheduled', 'in_progress')
       ) AS active_work_orders_count
     FROM public.contractors c
     LEFT JOIN public.contractor_skills cs
       ON cs.organization_id = c.organization_id
      AND cs.contractor_id = c.id
      AND cs.trade = $2::text
     WHERE c.organization_id = $1::uuid
     ORDER BY c.id ASC`,
    [params.organizationId, params.trade]
  );

  // Fetch all verified available future slots that do NOT overlap any active proposed/confirmed appointment
  const slotsRes = await executor.query<AvailabilityQueryRow>(
    `SELECT ca.id, ca.contractor_id, ca.starts_at, ca.ends_at
     FROM public.contractor_availability ca
     WHERE ca.organization_id = $1::uuid
       AND ca.status = 'available'
       AND ca.ends_at > $2::timestamptz
       AND NOT EXISTS (
         SELECT 1 FROM public.appointments a
         WHERE a.organization_id = ca.organization_id
           AND a.contractor_id = ca.contractor_id
           AND a.status IN ('proposed', 'confirmed')
           AND a.starts_at < ca.ends_at
           AND a.ends_at > ca.starts_at
       )
     ORDER BY ca.starts_at ASC`,
    [params.organizationId, nowIso]
  );

  const slotsByContractor = new Map<string, VerifiedAvailabilitySlot[]>();
  const slaDueMs = ctx.sla_due_at ? Date.parse(ctx.sla_due_at) : null;
  for (const row of slotsRes.rows) {
    const startIso = new Date(row.starts_at).toISOString();
    const endIso = new Date(row.ends_at).toISOString();
    const withinSla = slaDueMs === null ? true : Date.parse(startIso) <= slaDueMs;
    const list = slotsByContractor.get(row.contractor_id) ?? [];
    list.push({ slotId: row.id, startsAt: startIso, endsAt: endIso, withinSla });
    slotsByContractor.set(row.contractor_id, list);
  }

  const candidates: EligibleContractorCandidate[] = [];
  const rejected: RejectedContractorCandidate[] = [];

  for (const row of contractorsRes.rows) {
    if (excluded.has(row.contractor_id)) continue;

    if (!row.is_approved) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'unapproved',
        detail: 'Contractor is not on the organization approved vendor list.'
      });
      continue;
    }

    if (!row.membership_active) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'inactive_membership',
        detail: 'Contractor account does not hold an active organization membership.'
      });
      continue;
    }

    if (!row.has_trade) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'missing_trade',
        detail: `Contractor does not hold verified skill for trade "${params.trade}".`
      });
      continue;
    }

    if (!matchesPostalPrefix(ctx.postal_code, row.service_postal_prefixes)) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'out_of_service_area',
        detail: `Property postal code "${ctx.postal_code}" is outside contractor service prefixes.`
      });
      continue;
    }

    // Insurance check: expired insurance is ALWAYS blocked; missing insurance is blocked when policy enforces it
    if (row.insurance_verified_until) {
      const expiresMs = Date.parse(row.insurance_verified_until);
      if (Number.isFinite(expiresMs) && expiresMs <= now.getTime()) {
        rejected.push({
          contractorId: row.contractor_id,
          companyName: row.company_name,
          reasonCode: 'insurance_expired',
          detail: `Contractor liability insurance expired on ${new Date(expiresMs).toISOString()}.`
        });
        continue;
      }
    } else if (requireVerifiedInsurance && REGULATED_TRADES.has(params.trade)) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'insurance_unverified',
        detail: `Policy requires verified insurance expiry for regulated trade "${params.trade}".`
      });
      continue;
    }

    const qualMeta = (row.qualification_metadata ?? {}) as Record<string, unknown>;
    if (!hasRequiredQualifications(qualMeta, requiredQualificationsForTrade)) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'missing_qualification',
        detail: `Missing required qualification metadata (${requiredQualificationsForTrade.join(', ')}).`
      });
      continue;
    }

    const contractorCap = Number(row.skill_max_preauth_cents ?? 0);
    if (budgetExceeded || requestedPreauth > contractorCap) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'budget_exceeded',
        detail: `Requested preauthorized limit (${requestedPreauth}c) exceeds policy (${policyMaxPreauthCents}c) or contractor skill limit (${contractorCap}c).`
      });
      continue;
    }

    const slots = slotsByContractor.get(row.contractor_id) ?? [];
    if (slots.length === 0) {
      rejected.push({
        contractorId: row.contractor_id,
        companyName: row.company_name,
        reasonCode: 'no_verified_availability',
        detail: 'No verified non-overlapping available time slots exist (availability is never invented).'
      });
      continue;
    }

    // Prefer a slot inside SLA if available, else earliest verified slot
    const preferredSlot = slots.find((s) => s.withinSla) ?? slots[0];
    if (!preferredSlot) continue;
    candidates.push({
      contractorId: row.contractor_id,
      contractorUserId: row.contractor_user_id,
      companyName: row.company_name,
      trade: params.trade,
      isPrimarySkill: Boolean(row.is_primary_skill),
      maxPreauthorizedCents: contractorCap,
      insuranceVerifiedUntil: row.insurance_verified_until
        ? new Date(row.insurance_verified_until).toISOString()
        : null,
      qualificationMetadata: qualMeta,
      activeWorkOrdersCount: Number(row.active_work_orders_count ?? 0),
      nextVerifiedSlot: preferredSlot,
      allVerifiedSlots: slots
    });
  }

  // Deterministic ranking: within SLA first -> primary trade -> earliest slot -> lowest active workload -> contractorId
  candidates.sort((a, b) => {
    if (a.nextVerifiedSlot.withinSla !== b.nextVerifiedSlot.withinSla) {
      return a.nextVerifiedSlot.withinSla ? -1 : 1;
    }
    if (a.isPrimarySkill !== b.isPrimarySkill) {
      return a.isPrimarySkill ? -1 : 1;
    }
    const startDiff = Date.parse(a.nextVerifiedSlot.startsAt) - Date.parse(b.nextVerifiedSlot.startsAt);
    if (startDiff !== 0) return startDiff;
    if (a.activeWorkOrdersCount !== b.activeWorkOrdersCount) {
      return a.activeWorkOrdersCount - b.activeWorkOrdersCount;
    }
    return a.contractorId.localeCompare(b.contractorId);
  });

  return {
    organizationId: params.organizationId,
    complaintId: params.complaintId,
    trade: params.trade,
    postalCode: ctx.postal_code,
    slaDueAt: ctx.sla_due_at ? new Date(ctx.sla_due_at).toISOString() : null,
    policyMaxPreauthorizedCents: policyMaxPreauthCents,
    requestedPreauthorizedCents: requestedPreauth,
    budgetExceeded,
    candidates,
    rejected
  };
}
