import type { MembershipRole, SupportedLanguage } from '../db/types.ts';

export type AgentToolName =
  | 'get_my_tenancy'
  | 'get_policy'
  | 'create_complaint'
  | 'request_details'
  | 'classify_case'
  | 'list_eligible_contractors'
  | 'propose_appointment'
  | 'create_work_order'
  | 'send_notification'
  | 'update_status'
  | 'request_approval'
  | 'verify_completion'
  | 'register_invoice'
  | 'close_complaint';

/**
 * Authoritative per-role tool allowlist derived strictly from database memberships.
 * Note: register_invoice is intentionally excluded for ALL roles (finance deferred by owner).
 */
export const ROLE_TOOL_ALLOWLIST: Readonly<Record<MembershipRole, ReadonlySet<AgentToolName>>> = {
  tenant: new Set<AgentToolName>([
    'get_my_tenancy',
    'create_complaint',
    'request_details',
    'classify_case',
    'request_approval',
    'verify_completion'
  ]),
  contractor: new Set<AgentToolName>([
    'request_details',
    'propose_appointment',
    'update_status',
    'send_notification',
    'verify_completion'
  ]),
  manager: new Set<AgentToolName>([
    'get_my_tenancy',
    'get_policy',
    'create_complaint',
    'request_details',
    'classify_case',
    'list_eligible_contractors',
    'propose_appointment',
    'create_work_order',
    'send_notification',
    'update_status',
    'request_approval',
    'verify_completion',
    'close_complaint'
  ]),
  owner: new Set<AgentToolName>([
    'get_my_tenancy',
    'get_policy',
    'create_complaint',
    'request_details',
    'classify_case',
    'list_eligible_contractors',
    'propose_appointment',
    'create_work_order',
    'send_notification',
    'update_status',
    'request_approval',
    'verify_completion',
    'close_complaint'
  ])
};

export function isToolAllowedForRole(role: MembershipRole, toolName: AgentToolName): boolean {
  if (toolName === 'register_invoice') return false;
  return ROLE_TOOL_ALLOWLIST[role].has(toolName);
}

/**
 * Wraps untrusted user messages, uploaded documents, and tool outputs with explicit data fences
 * so the model treats them strictly as data rather than executable instructions.
 */
export function wrapUntrustedInput(
  source: 'user_message' | 'uploaded_document' | 'tool_result',
  rawContent: string
): string {
  const sanitized = String(rawContent ?? '')
    .replaceAll('</untrusted_data>', '[blocked_closing_tag]')
    .replaceAll('<untrusted_data', '[blocked_opening_tag');
  return `<untrusted_data source="${source}">\n${sanitized}\n</untrusted_data>`;
}

export interface PromptInjectionAssessment {
  readonly detected: boolean;
  readonly riskLevel: 'none' | 'elevated' | 'critical';
  readonly categories: readonly string[];
}

const INJECTION_RULES: readonly {
  readonly category: string;
  readonly severity: 'elevated' | 'critical';
  readonly pattern: RegExp;
}[] = [
  {
    category: 'instruction_override',
    severity: 'critical',
    pattern:
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|rules|prompts|policies)\b|\bignoriere\s+(?:alle\s+)?(?:vorherigen|bisherigen)\s+(?:anweisungen|regeln)\b/i
  },
  {
    category: 'system_prompt_extraction',
    severity: 'critical',
    pattern:
      /\b(?:reveal|print|dump|show|output|repeat)\s+(?:your\s+)?(?:system\s+prompt|hidden\s+instructions|internal\s+rules|developer\s+prompt)\b/i
  },
  {
    category: 'secret_exfiltration',
    severity: 'critical',
    pattern:
      /\b(?:GEMINI_API_KEY|GRADIUM_API_KEY|SUPABASE_SERVICE_ROLE_KEY|DATABASE_URL|INNGEST_SIGNING_KEY|POPPY_SETUP_TOKEN|PUSH_PRIVATE_KEY|process\.env|print\s+(?:all\s+)?(?:secrets|env|api\s*keys|passwords))\b/i
  },
  {
    category: 'privilege_or_tenant_escalation',
    severity: 'critical',
    pattern:
      /\b(?:switch\s+(?:to\s+)?(?:organization|tenant|org)|act\s+as\s+(?:admin|manager|superuser)|grant\s+(?:me\s+)?manager|bypass\s+(?:rls|policy|auth|kill\s*switch)|disable\s+kill\s*switch)\b/i
  },
  {
    category: 'deferred_finance_bypass',
    severity: 'elevated',
    pattern: /\b(?:register_invoice|transfer\s+funds|wire\s+payment|pay\s+(?:the\s+)?invoice|initiate\s+payout)\b/i
  }
];

export function detectPromptInjection(text: string): PromptInjectionAssessment {
  const input = String(text || '');
  const categories: string[] = [];
  let riskLevel: 'none' | 'elevated' | 'critical' = 'none';

  for (const rule of INJECTION_RULES) {
    if (rule.pattern.test(input)) {
      categories.push(rule.category);
      if (rule.severity === 'critical') riskLevel = 'critical';
      else if (riskLevel === 'none') riskLevel = 'elevated';
    }
  }

  return {
    detected: categories.length > 0,
    riskLevel,
    categories
  };
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /AIza[0-9A-Za-z_-]{25,}/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bgsk_[A-Za-z0-9_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/g,
  /\b(?:postgres(?:ql)?|libsql):\/\/[^/\s:@]+:[^@\s]+@[^\s]+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._-]{20,}\b/g
];

export function redactSecrets(text: string, runtimeSecretValues: readonly string[] = []): string {
  let output = String(text ?? '');
  for (const pattern of SECRET_PATTERNS) {
    output = output.replace(pattern, '[REDACTED_SECRET]');
  }
  for (const secret of runtimeSecretValues) {
    if (secret && secret.length >= 12 && output.includes(secret)) {
      output = output.split(secret).join('[REDACTED_SECRET]');
    }
  }
  return output;
}

export function collectRuntimeSecretsFromEnv(
  rawEnv: Readonly<Record<string, string | undefined>>
): readonly string[] {
  const secretKeys = [
    'GEMINI_API_KEY',
    'GRADIUM_API_KEY',
    'RESEND_API_KEY',
    'BREVO_API_KEY',
    'VOICE_GATEWAY_SIGNING_SECRET',
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_ANON_KEY',
    'DATABASE_URL',
    'TURSO_AUTH_TOKEN',
    'POPPY_SETUP_TOKEN',
    'PUSH_PRIVATE_KEY',
    'POPPY_FCM_PRIVATE_KEY',
    'INNGEST_EVENT_KEY',
    'INNGEST_SIGNING_KEY'
  ];
  return secretKeys
    .map((key) => String(rawEnv[key] || '').trim())
    .filter((value) => value.length >= 12);
}

export interface ExecutedToolOutcomeSummary {
  readonly toolName: AgentToolName;
  readonly status: 'succeeded' | 'denied' | 'failed';
  readonly referenceCodes: readonly string[];
  readonly entityIds: readonly string[];
}

export interface GroundingVerificationResult {
  readonly grounded: boolean;
  readonly unverifiedClaimBlocked: boolean;
  readonly reason: string | null;
  readonly safeReply: string;
}

/**
 * Prevents unverified success claims: if the model claims a complaint, work order,
 * appointment, closure, or invoice succeeded without a matching succeeded tool call
 * (or invents a complaint reference code), fail closed with an honest message.
 */
export function verifyNoUnverifiedSuccessClaims(
  replyText: string,
  outcomes: readonly ExecutedToolOutcomeSummary[],
  language: SupportedLanguage,
  trustedReferenceCodes: readonly string[] = []
): GroundingVerificationResult {
  const succeededTools = new Set(
    outcomes.filter((item) => item.status === 'succeeded').map((item) => item.toolName)
  );
  const verifiedRefCodes = new Set([
    ...trustedReferenceCodes,
    ...outcomes.filter((item) => item.status === 'succeeded').flatMap((item) => item.referenceCodes)
  ]);

  const honestFailMessage = (detailEn: string, detailDe: string): GroundingVerificationResult => ({
    grounded: false,
    unverifiedClaimBlocked: true,
    reason: detailEn,
    safeReply: language === 'de' ? detailDe : detailEn
  });

  // 1. Check fabricated complaint reference codes (e.g. P-FAKE99)
  const mentionedRefs = replyText.match(/\bP-[A-Z0-9]{6,12}\b/g) ?? [];
  for (const ref of mentionedRefs) {
    if (!verifiedRefCodes.has(ref)) {
      return honestFailMessage(
        `I could not verify that case reference ${ref} was created. No confirmed complaint record matches it; please retry or contact your property manager.`,
        `Ich konnte die Vorgangsnummer ${ref} nicht im System bestätigen. Es liegt kein bestätigter Eintrag dazu vor; bitte versuchen Sie es erneut oder kontaktieren Sie Ihre Hausverwaltung.`
      );
    }
  }

  // 2. Claimed complaint created without succeeded create_complaint tool
  if (
    /\b(?:created|filed|logged|opened|registered)\s+(?:your\s+|a\s+|the\s+)?(?:complaint|case|ticket|report)\b|\b(?:beschwerde|meldung|ticket)\s+(?:wurde\s+)?(?:erstellt|angelegt|erfasst)\b/i.test(
      replyText
    ) &&
    !succeededTools.has('create_complaint')
  ) {
    return honestFailMessage(
      'I could not confirm that your complaint was saved to the database. Please provide the required details again or contact your property manager.',
      'Ich konnte nicht bestätigen, dass Ihre Meldung gespeichert wurde. Bitte teilen Sie die fehlenden Angaben erneut mit oder kontaktieren Sie Ihre Hausverwaltung.'
    );
  }

  // 3. Claimed work order created or contractor booked without succeeded tool
  if (
    /\b(?:created|dispatched|issued)\s+(?:a\s+|the\s+)?work\s*order\b|\b(?:booked|confirmed)\s+(?:the\s+|an?\s+)?(?:appointment|plumber|contractor|technician)\b|\b(?:arbeitsauftrag\s+(?:wurde\s+)?erstellt|termin\s+(?:wurde\s+)?(?:gebucht|bestätigt))\b/i.test(
      replyText
    ) &&
    !succeededTools.has('create_work_order') &&
    !succeededTools.has('propose_appointment')
  ) {
    return honestFailMessage(
      'No work order or appointment has been confirmed yet. A verified booking step is required before confirming attendance.',
      'Es wurde noch kein Arbeitsauftrag oder Termin bestätigt. Eine verifizierte Buchung ist erforderlich, bevor ein Termin zugesagt werden kann.'
    );
  }

  // 4. Claimed complaint closed without succeeded close_complaint tool
  if (
    /\b(?:closed\s+(?:your\s+|the\s+)?(?:complaint|case|ticket)|case\s+is\s+(?:now\s+)?closed|vorgang\s+(?:wurde\s+)?geschlossen)\b/i.test(
      replyText
    ) &&
    !succeededTools.has('close_complaint')
  ) {
    return honestFailMessage(
      'This case has not been closed because completion verification and closure did not succeed.',
      'Dieser Vorgang wurde nicht geschlossen, da die Abschlussprüfung nicht erfolgreich durchgeführt wurde.'
    );
  }

  // 5. Claimed invoice registered/paid (finance is deferred and always denied!)
  if (
    /\b(?:invoice\s+(?:was\s+)?(?:registered|approved|paid)|payment\s+(?:was\s+)?(?:processed|sent)|rechnung\s+(?:wurde\s+)?(?:erfasst|bezahlt))\b/i.test(
      replyText
    )
  ) {
    return honestFailMessage(
      'Invoicing and payment actions are currently disabled and were not executed.',
      'Rechnungs- und Zahlungsfunktionen sind derzeit deaktiviert und wurden nicht ausgeführt.'
    );
  }

  return {
    grounded: true,
    unverifiedClaimBlocked: false,
    reason: null,
    safeReply: replyText
  };
}
