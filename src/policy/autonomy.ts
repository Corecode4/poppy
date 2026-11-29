import type { AutonomyMode, PlatformConfig } from '../config/env.ts';

export const AUTONOMY_POLICY_VERSION = '2026-11-29.foundation.v1';

export type RoutineAutonomyAction =
  | 'intake_complaint'
  | 'ask_clarification'
  | 'classify_triage'
  | 'send_status_update'
  | 'propose_appointment'
  | 'dispatch_preauthorized_work_order'
  | 'record_completion_evidence'
  | 'close_verified_complaint';

export type BlockedOrEscalatedAction =
  | 'legal_decision'
  | 'hazardous_action'
  | 'emergency_self_diagnosis'
  | 'unapproved_spending'
  | 'financial_payment'
  | 'invoice_settlement'
  | 'external_purchase';

export type AutonomyAction = RoutineAutonomyAction | BlockedOrEscalatedAction;

export type KillSwitchName = 'autonomy' | 'ai' | 'voice' | 'dispatch';

export interface KillSwitchState {
  readonly autonomy: boolean;
  readonly ai: boolean;
  readonly voice: boolean;
  readonly dispatch: boolean;
}

export interface AutonomyBudgets {
  readonly maxAgentSteps: number;
  readonly maxDailyAiTokens: number;
  readonly maxDailyGradiumCredits: number;
  readonly maxPreauthMaintenanceCents: number;
}

export interface AutonomyUsageSnapshot {
  readonly currentAgentSteps?: number;
  readonly dailyAiTokensUsed?: number;
  readonly dailyGradiumCreditsUsed?: number;
  readonly estimatedSpendCents?: number;
}

export interface AutonomyEvaluationRequest {
  readonly action: AutonomyAction;
  readonly requiresAi?: boolean;
  readonly requiresVoice?: boolean;
  readonly requiresDispatch?: boolean;
  readonly isEmergency?: boolean;
  readonly hasExplicitManagerApproval?: boolean;
  readonly usage?: AutonomyUsageSnapshot;
}

export interface AutonomyDecision {
  readonly allowed: boolean;
  readonly decision: 'allow' | 'deny' | 'escalate';
  readonly reasonCode: string;
  readonly reason: string;
  readonly policyVersion: string;
}

const HARD_BLOCKED_ACTIONS: ReadonlySet<BlockedOrEscalatedAction> = new Set([
  'legal_decision',
  'hazardous_action',
  'emergency_self_diagnosis',
  'unapproved_spending',
  'financial_payment',
  'invoice_settlement',
  'external_purchase'
]);

const ASSIST_ONLY_READ_ACTIONS: ReadonlySet<AutonomyAction> = new Set([
  'intake_complaint',
  'ask_clarification',
  'classify_triage'
]);

export class RuntimeKillSwitchStore {
  readonly #baseline: KillSwitchState;
  readonly #overrides: Partial<Record<KillSwitchName, boolean>> = {};

  constructor(initial: KillSwitchState) {
    this.#baseline = { ...initial };
  }

  getState(): KillSwitchState {
    return {
      autonomy: this.#overrides.autonomy ?? this.#baseline.autonomy,
      ai: this.#overrides.ai ?? this.#baseline.ai,
      voice: this.#overrides.voice ?? this.#baseline.voice,
      dispatch: this.#overrides.dispatch ?? this.#baseline.dispatch
    };
  }

  setOverride(name: KillSwitchName, tripped: boolean): KillSwitchState {
    // Baseline env kill switch is fail-closed: runtime overrides can trip a switch on,
    // and can clear only runtime-tripped overrides (never disable an env-locked kill switch).
    if (this.#baseline[name] && !tripped) {
      throw new Error(`Kill switch "${name}" is locked ON by environment configuration.`);
    }
    this.#overrides[name] = tripped;
    return this.getState();
  }

  clearOverrides(): KillSwitchState {
    delete this.#overrides.autonomy;
    delete this.#overrides.ai;
    delete this.#overrides.voice;
    delete this.#overrides.dispatch;
    return this.getState();
  }
}

export interface AutonomyPolicyContext {
  readonly mode: AutonomyMode;
  readonly budgets: AutonomyBudgets;
  readonly killSwitches: KillSwitchState;
  readonly financeModuleEnabled: boolean;
}

export function createAutonomyContext(
  config: PlatformConfig,
  runtimeKillSwitches?: RuntimeKillSwitchStore
): AutonomyPolicyContext {
  return {
    mode: config.autonomy.mode,
    budgets: { ...config.autonomy.budgets },
    killSwitches: runtimeKillSwitches ? runtimeKillSwitches.getState() : { ...config.autonomy.killSwitches },
    financeModuleEnabled: config.featureFlags.financeModuleEnabled
  };
}

/**
 * Deterministic, fail-closed policy guard.
 * Default posture: routine preauthorized maintenance only.
 * No automatic legal decisions, hazardous actions, emergency self-diagnosis,
 * unapproved spending, external purchases, or deferred finance actions.
 */
export function evaluateAutonomyAction(
  request: AutonomyEvaluationRequest,
  context: AutonomyPolicyContext
): AutonomyDecision {
  const deny = (reasonCode: string, reason: string, decision: 'deny' | 'escalate' = 'deny'): AutonomyDecision => ({
    allowed: false,
    decision,
    reasonCode,
    reason,
    policyVersion: AUTONOMY_POLICY_VERSION
  });

  if (request.action === 'financial_payment' || request.action === 'invoice_settlement') {
    return deny(
      'FINANCE_DEFERRED',
      'Financial, invoicing, and payment actions are disabled per owner scope directive.',
      'deny'
    );
  }

  if (HARD_BLOCKED_ACTIONS.has(request.action as BlockedOrEscalatedAction)) {
    const decision =
      request.action === 'legal_decision' ||
      request.action === 'hazardous_action' ||
      request.action === 'emergency_self_diagnosis'
        ? 'escalate'
        : 'deny';
    return deny(
      `BLOCKED_${request.action.toUpperCase()}`,
      `Action "${request.action}" is never permitted for autonomous execution and must be escalated to authorized staff or emergency services.`,
      decision
    );
  }

  if (request.isEmergency && request.action !== 'intake_complaint' && request.action !== 'classify_triage') {
    return deny(
      'EMERGENCY_ESCALATION_REQUIRED',
      'Emergency incidents bypass routine autonomous dispatch and require immediate approved safety messaging and human/on-call escalation.',
      'escalate'
    );
  }

  if (context.mode === 'disabled' || context.killSwitches.autonomy) {
    return deny(
      'KILL_SWITCH_AUTONOMY',
      'Global autonomy kill switch is active; route action to human manager queue.',
      'escalate'
    );
  }

  if (request.requiresAi && context.killSwitches.ai) {
    return deny('KILL_SWITCH_AI', 'AI kill switch is active; fall back to deterministic handling.', 'escalate');
  }

  if (request.requiresVoice && context.killSwitches.voice) {
    return deny('KILL_SWITCH_VOICE', 'Voice kill switch is active; fall back to text communication.', 'deny');
  }

  if (
    (request.requiresDispatch || request.action === 'dispatch_preauthorized_work_order') &&
    context.killSwitches.dispatch
  ) {
    return deny(
      'KILL_SWITCH_DISPATCH',
      'Dispatch kill switch is active; queue work order for manager review.',
      'escalate'
    );
  }

  if (context.mode === 'assist_only' && !ASSIST_ONLY_READ_ACTIONS.has(request.action)) {
    return deny(
      'ASSIST_ONLY_MODE',
      `Autonomy mode is "assist_only"; "${request.action}" requires manager approval.`,
      'escalate'
    );
  }

  const usage = request.usage ?? {};

  if (usage.currentAgentSteps !== undefined && usage.currentAgentSteps >= context.budgets.maxAgentSteps) {
    return deny(
      'BUDGET_AGENT_STEPS_EXCEEDED',
      `Agent step budget reached (${usage.currentAgentSteps}/${context.budgets.maxAgentSteps}); escalate to human.`,
      'escalate'
    );
  }

  if (
    request.requiresAi &&
    usage.dailyAiTokensUsed !== undefined &&
    usage.dailyAiTokensUsed >= context.budgets.maxDailyAiTokens
  ) {
    return deny(
      'BUDGET_AI_TOKENS_EXCEEDED',
      `Daily AI token budget reached (${usage.dailyAiTokensUsed}/${context.budgets.maxDailyAiTokens}).`,
      'escalate'
    );
  }

  if (
    request.requiresVoice &&
    usage.dailyGradiumCreditsUsed !== undefined &&
    usage.dailyGradiumCreditsUsed >= context.budgets.maxDailyGradiumCredits
  ) {
    return deny(
      'BUDGET_GRADIUM_CREDITS_EXCEEDED',
      `Daily Gradium credit budget reached (${usage.dailyGradiumCreditsUsed}/${context.budgets.maxDailyGradiumCredits}); switch to text fallback.`,
      'deny'
    );
  }

  if (
    usage.estimatedSpendCents !== undefined &&
    usage.estimatedSpendCents > context.budgets.maxPreauthMaintenanceCents &&
    !request.hasExplicitManagerApproval
  ) {
    return deny(
      'BUDGET_PREAUTH_SPEND_EXCEEDED',
      `Estimated cost (${usage.estimatedSpendCents} cents) exceeds preauthorized routine limit (${context.budgets.maxPreauthMaintenanceCents} cents); manager approval required.`,
      'escalate'
    );
  }

  return {
    allowed: true,
    decision: 'allow',
    reasonCode: 'ROUTINE_PREAUTHORIZED_ALLOWED',
    reason: `Action "${request.action}" permitted under default safe autonomy policy.`,
    policyVersion: AUTONOMY_POLICY_VERSION
  };
}
