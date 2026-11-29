import { z } from 'zod';
import { classifyMaintenanceDeterministically } from '../agent/tools.ts';
import type {
  ComplaintCategory,
  ComplaintUrgency,
  SupportedLanguage,
  TradeType
} from '../db/types.ts';
import {
  EMERGENCY_SAFETY_TEMPLATES,
  MISSING_FIELD_QUESTIONS,
  type RequiredIntakeField
} from './templates.ts';

export interface OrgPolicyRulesConfig {
  readonly extraEmergencyKeywords?: readonly string[];
  readonly extraUrgentKeywords?: readonly string[];
  readonly categoryUrgencyOverrides?: Readonly<Partial<Record<ComplaintCategory, ComplaintUrgency>>>;
  readonly requirePhotoForCategories?: readonly ComplaintCategory[];
  readonly minFactsBeforeDispatch?: readonly RequiredIntakeField[];
}

export interface ActiveOrgPolicy {
  readonly id: string | null;
  readonly policyVersion: string;
  readonly slaEmergencyMinutes: number;
  readonly slaUrgentMinutes: number;
  readonly slaRoutineHours: number;
  readonly rules: OrgPolicyRulesConfig;
}

export const OrgPolicyRulesSchema = z
  .object({
    extraEmergencyKeywords: z.array(z.string().min(2).max(60)).max(30).optional(),
    extraUrgentKeywords: z.array(z.string().min(2).max(60)).max(30).optional(),
    categoryUrgencyOverrides: z
      .record(
        z.enum([
          'water_leak',
          'heating',
          'electrical',
          'locks',
          'appliances',
          'general_maintenance',
          'emergency_hazard'
        ]),
        z.enum(['emergency', 'urgent', 'routine'])
      )
      .optional(),
    requirePhotoForCategories: z
      .array(
        z.enum([
          'water_leak',
          'heating',
          'electrical',
          'locks',
          'appliances',
          'general_maintenance',
          'emergency_hazard'
        ])
      )
      .optional(),
    minFactsBeforeDispatch: z
      .array(z.enum(['symptoms', 'onset', 'location', 'access_preferences']))
      .optional()
  })
  .passthrough();

export interface IntakeFactInput {
  readonly title?: string;
  readonly symptoms: string;
  readonly onsetDescription?: string | null;
  readonly locationInUnit?: string | null;
  readonly accessPreferences?: string | null;
  readonly severityIndicators?: readonly string[];
  readonly hasPhoto?: boolean;
  readonly language: SupportedLanguage;
}

export interface DeterministicTriageEvaluation {
  readonly route: 'emergency' | 'urgent' | 'routine';
  readonly category: ComplaintCategory;
  readonly urgency: ComplaintUrgency;
  readonly suggestedTrade: TradeType;
  readonly slaDueAt: string;
  readonly escalationRequired: boolean;
  readonly factsSufficientForDispatch: boolean;
  readonly missingFields: readonly RequiredIntakeField[];
  readonly followUpQuestions: readonly string[];
  readonly hazardTriggers: readonly string[];
  readonly approvedSafetyMessage: string | null;
  readonly initialStatus: 'escalated' | 'awaiting_assignment' | 'intake';
}

const DEFAULT_REQUIRED_FACTS: readonly RequiredIntakeField[] = [
  'symptoms',
  'onset',
  'location',
  'access_preferences'
];

function pickApprovedSafetyMessage(
  triggers: readonly string[],
  language: SupportedLanguage
): string {
  const templates = EMERGENCY_SAFETY_TEMPLATES[language];
  if (triggers.includes('gas_leak')) return templates.gas;
  if (triggers.includes('fire_or_smoke')) return templates.fire;
  if (triggers.includes('electrical_danger')) return templates.electrical;
  if (triggers.includes('active_flooding')) return templates.flooding;
  return templates.generic;
}

/**
 * Deterministic safety classifier backed by configurable organization policy rules.
 * Guarantees immediate emergency safety messaging, SLA deadlines, escalation paths,
 * and verification of sufficient facts before dispatch.
 */
export function evaluateIntakeTriage(
  facts: IntakeFactInput,
  policy: ActiveOrgPolicy,
  nowMs = Date.now()
): DeterministicTriageEvaluation {
  const combinedText = [
    facts.title ?? '',
    facts.symptoms,
    facts.onsetDescription ?? '',
    facts.locationInUnit ?? '',
    ...(facts.severityIndicators ?? [])
  ]
    .join(' ')
    .trim();

  const base = classifyMaintenanceDeterministically(combinedText);
  const lower = combinedText.toLowerCase();

  const hazardTriggers = [...base.hazardTriggers];
  for (const kw of policy.rules.extraEmergencyKeywords ?? []) {
    if (kw && lower.includes(kw.toLowerCase())) {
      hazardTriggers.push(`org_rule:${kw.toLowerCase()}`);
    }
  }

  let category: ComplaintCategory = hazardTriggers.length > 0 ? 'emergency_hazard' : base.category;
  let urgency: ComplaintUrgency = hazardTriggers.length > 0 ? 'emergency' : base.urgency;

  // Apply configurable org urgent keywords (never downgrades emergency)
  if (urgency === 'routine') {
    for (const kw of policy.rules.extraUrgentKeywords ?? []) {
      if (kw && lower.includes(kw.toLowerCase())) {
        urgency = 'urgent';
        break;
      }
    }
  }

  // Apply configurable org category urgency override (never downgrades emergency)
  const overrideUrgency = policy.rules.categoryUrgencyOverrides?.[category];
  if (overrideUrgency && urgency !== 'emergency') {
    if (overrideUrgency === 'emergency') {
      urgency = 'emergency';
      category = 'emergency_hazard';
      hazardTriggers.push(`org_override:${base.category}`);
    } else if (overrideUrgency === 'urgent' && urgency === 'routine') {
      urgency = 'urgent';
    }
  }

  // Severity indicators like "no heat in winter", "water spreading", "cannot lock front door"
  if (
    urgency === 'routine' &&
    (facts.severityIndicators ?? []).some((ind) =>
      /spreading|escalating|no_heat|unsecured_door|child_or_elderly|worsening|ausbreitend/i.test(ind)
    )
  ) {
    urgency = 'urgent';
  }

  const route: 'emergency' | 'urgent' | 'routine' = urgency;

  // Compute deterministic SLA deadline
  const slaOffsetMs =
    route === 'emergency'
      ? policy.slaEmergencyMinutes * 60_000
      : route === 'urgent'
        ? policy.slaUrgentMinutes * 60_000
        : policy.slaRoutineHours * 3_600_000;
  const slaDueAt = new Date(nowMs + slaOffsetMs).toISOString();

  // Check required verified facts before dispatch
  const requiredFields = policy.rules.minFactsBeforeDispatch ?? DEFAULT_REQUIRED_FACTS;
  const missingFields: RequiredIntakeField[] = [];
  for (const field of requiredFields) {
    if (field === 'symptoms' && facts.symptoms.trim().length < 8) missingFields.push('symptoms');
    if (field === 'onset' && !facts.onsetDescription?.trim()) missingFields.push('onset');
    if (field === 'location' && !facts.locationInUnit?.trim()) missingFields.push('location');
    if (field === 'access_preferences' && !facts.accessPreferences?.trim()) {
      missingFields.push('access_preferences');
    }
  }

  const followUpQuestions = missingFields.map(
    (field) => MISSING_FIELD_QUESTIONS[facts.language][field]
  );

  const isEmergency = route === 'emergency';
  const factsSufficientForDispatch = !isEmergency && missingFields.length === 0;
  const initialStatus: 'escalated' | 'awaiting_assignment' | 'intake' = isEmergency
    ? 'escalated'
    : factsSufficientForDispatch
      ? 'awaiting_assignment'
      : 'intake';

  return {
    route,
    category,
    urgency,
    suggestedTrade: base.suggestedTrade,
    slaDueAt,
    escalationRequired: isEmergency,
    factsSufficientForDispatch,
    missingFields,
    followUpQuestions,
    hazardTriggers,
    approvedSafetyMessage: isEmergency
      ? pickApprovedSafetyMessage(hazardTriggers, facts.language)
      : null,
    initialStatus
  };
}
