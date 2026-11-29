import { randomUUID } from 'node:crypto';
import type { Content } from '@google/genai';
import type { PlatformFoundation } from '../adapters/registry.ts';
import { AUTONOMY_POLICY_VERSION } from '../policy/autonomy.ts';
import { assertNoForbiddenKeys, resolveActorMembership } from '../db/queries.ts';
import type { PostgresExecutor, SupportedLanguage } from '../db/types.ts';
import {
  estimateGeminiCostUsd,
  type AgentModelClient
} from './gemini-client.ts';
import {
  selectAgentHandler,
  type AgentHandlerKind,
  type VerifiedActiveComplaintContext,
  type VerifiedTenancyContext
} from './handlers.ts';
import {
  ROLE_TOOL_ALLOWLIST,
  redactSecrets,
  verifyNoUnverifiedSuccessClaims,
  wrapUntrustedInput,
  type AgentToolName,
  type ExecutedToolOutcomeSummary
} from './security.ts';
import {
  buildFunctionDeclarationsForRole,
  executeGuardedTool,
  type GuardedToolResult
} from './tools.ts';

export interface AgentRunBounds {
  readonly maxSteps?: number;
  readonly timeoutMs?: number;
  readonly maxTotalTokens?: number;
  readonly maxOutputTokensPerTurn?: number;
  readonly maxEstimatedCostUsd?: number;
}

export interface MasterAgentRequest {
  readonly executor: PostgresExecutor;
  readonly foundation: PlatformFoundation;
  readonly modelClient: AgentModelClient;
  readonly actorUserId: string;
  readonly organizationId: string;
  readonly userMessage: string;
  readonly uploadedDocuments?: readonly { readonly filename: string; readonly extractedText: string }[];
  readonly language?: SupportedLanguage;
  readonly conversationId?: string | null;
  readonly complaintId?: string | null;
  readonly correlationId?: string;
  readonly idempotencyKey?: string;
  readonly runtimeSecrets?: readonly string[];
  readonly bounds?: AgentRunBounds;
}

export interface MasterAgentResult {
  readonly runId: string | null;
  readonly correlationId: string;
  readonly status: 'completed' | 'escalated' | 'halted' | 'failed';
  readonly handler: AgentHandlerKind;
  readonly mode: 'live' | 'mock';
  readonly modelName: string;
  readonly policyVersion: string;
  readonly reply: string;
  readonly escalated: boolean;
  readonly needsFollowUpQuestion: boolean;
  readonly unverifiedClaimBlocked: boolean;
  readonly promptInjectionDetected: boolean;
  readonly toolOutcomes: readonly {
    readonly toolName: AgentToolName;
    readonly status: 'succeeded' | 'denied' | 'failed';
    readonly reasonCode: string;
    readonly referenceCodes: readonly string[];
    readonly entityIds: readonly string[];
  }[];
  readonly usage: {
    readonly stepsUsed: number;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly estimatedCostUsd: number;
  };
}

function detectLanguage(text: string, fallback: SupportedLanguage): SupportedLanguage {
  if (/\b(?:heizung|wasserhahn|steckdose|mieter|wohnung|tropft|kaputt|notfall|gasgeruch|bitte|danke|hallo)\b/i.test(text)) {
    return 'de';
  }
  if (/\b(?:heating|leaking|plumber|sink|tenant|apartment|please|emergency|gas leak|broken)\b/i.test(text)) {
    return 'en';
  }
  return fallback;
}

export async function runMasterAgent(req: MasterAgentRequest): Promise<MasterAgentResult> {
  const correlationId = req.correlationId ?? `corr-${randomUUID()}`;
  const language: SupportedLanguage = req.language ?? detectLanguage(req.userMessage, 'de');
  const runtimeSecrets = req.runtimeSecrets ?? [];

  const maxSteps = Math.min(
    req.bounds?.maxSteps ?? req.foundation.config.autonomy.budgets.maxAgentSteps,
    req.foundation.config.autonomy.budgets.maxAgentSteps
  );
  const timeoutMs = Math.max(1_000, Math.min(req.bounds?.timeoutMs ?? 25_000, 60_000));
  const maxTotalTokens = Math.min(
    req.bounds?.maxTotalTokens ?? 16_000,
    req.foundation.config.autonomy.budgets.maxDailyAiTokens
  );
  const maxOutputTokensPerTurn = Math.max(128, Math.min(req.bounds?.maxOutputTokensPerTurn ?? 1024, 2048));
  const maxEstimatedCostUsd = req.bounds?.maxEstimatedCostUsd ?? 0.25;

  // 1. Server-derived identity & organization membership verification (never trust client role claims)
  const actor = await resolveActorMembership(req.executor, req.actorUserId, req.organizationId);
  if (!actor) {
    return {
      runId: null,
      correlationId,
      status: 'failed',
      handler: 'communication',
      mode: req.modelClient.mode,
      modelName: req.modelClient.modelName,
      policyVersion: AUTONOMY_POLICY_VERSION,
      reply:
        language === 'de'
          ? 'Zugriff verweigert: Keine aktive Organisationsmitgliedschaft für dieses Konto gefunden.'
          : 'Access denied: no active organization membership found for this account.',
      escalated: false,
      needsFollowUpQuestion: false,
      unverifiedClaimBlocked: false,
      promptInjectionDetected: false,
      toolOutcomes: [],
      usage: { stepsUsed: 0, inputTokens: 0, outputTokens: 0, estimatedCostUsd: 0 }
    };
  }

  // 1b. Resolve server-verified active complaint & conversation context (strictly under caller RLS scope)
  let activeComplaint: VerifiedActiveComplaintContext | null = null;
  let verifiedConversationId: string | null = null;
  let conversationComplaintId: string | null = null;
  const priorHistoryContents: Content[] = [];
  if (req.conversationId) {
    const convCtx = await req.executor.asActor(actor.userId, async (tx) => {
      const convRes = await tx.query<{ id: string; complaint_id: string | null }>(
        `SELECT id, complaint_id
         FROM public.conversations
         WHERE id = $1 AND organization_id = $2`,
        [req.conversationId, actor.organizationId]
      );
      const conv = convRes.rows[0];
      if (!conv) return null;
      const msgRes = await tx.query<{ sender_role: string; body: string }>(
        `SELECT sender_role, body
         FROM public.conversation_messages
         WHERE conversation_id = $1 AND organization_id = $2
         ORDER BY created_at DESC
         LIMIT 16`,
        [conv.id, actor.organizationId]
      );
      return {
        id: conv.id,
        complaintId: conv.complaint_id,
        messages: [...msgRes.rows].reverse()
      };
    });

    if (convCtx) {
      verifiedConversationId = convCtx.id;
      conversationComplaintId = convCtx.complaintId;
      for (const row of convCtx.messages) {
        const text = row.body.trim();
        if (!text) continue;
        const role: 'user' | 'model' = row.sender_role === 'agent' ? 'model' : 'user';
        const partText = role === 'user' ? wrapUntrustedInput('user_message', text) : text;
        const prev = priorHistoryContents.at(-1);
        if (prev && prev.role === role) {
          prev.parts = [...(prev.parts ?? []), { text: partText }];
        } else if (role === 'user' || priorHistoryContents.length > 0) {
          priorHistoryContents.push({ role, parts: [{ text: partText }] });
        }
      }
      // Persist incoming user utterance immediately so mid-turn interruptions never lose context.
      const persistedUserBody = redactSecrets(req.userMessage.trim(), runtimeSecrets).slice(0, 4000);
      if (persistedUserBody) {
        await req.executor.asActor(actor.userId, async (tx) => {
          await tx.query(
            `INSERT INTO public.conversation_messages (
               organization_id, conversation_id, sender_user_id, sender_role, body
             ) VALUES ($1, $2, $3, $4, $5)`,
            [
              actor.organizationId,
              convCtx.id,
              actor.userId,
              actor.role === 'owner' ? 'manager' : actor.role,
              persistedUserBody
            ]
          );
        });
      }
    }
  }

  const effectiveComplaintId = req.complaintId ?? conversationComplaintId ?? null;
  let activeTenancy: VerifiedTenancyContext | null = null;
  if (effectiveComplaintId || actor.role === 'tenant') {
    const resolvedCtx = await req.executor.asActor(actor.userId, async (tx) => {
      let complaint: VerifiedActiveComplaintContext | null = null;
      let tenancy: VerifiedTenancyContext | null = null;
      if (effectiveComplaintId) {
        const res = await tx.query<{
          id: string;
          reference_code: string;
          title: string;
          status: string;
          version: number;
        }>(
          `SELECT id, reference_code, title, status, version
           FROM public.complaints
           WHERE id = $1 AND organization_id = $2`,
          [effectiveComplaintId, actor.organizationId]
        );
        const row = res.rows[0];
        if (row) {
          complaint = {
            id: row.id,
            referenceCode: row.reference_code,
            title: row.title,
            status: row.status,
            version: Number(row.version)
          };
        }
      }
      if (actor.role === 'tenant') {
        const tRes = await tx.query<{
          property_id: string;
          unit_id: string;
          property_code: string;
          unit_code: string;
        }>(
          `SELECT p.id AS property_id, u.id AS unit_id, p.property_code, u.unit_code
           FROM public.tenancies t
           JOIN public.units u ON u.organization_id = t.organization_id AND u.id = t.unit_id
           JOIN public.properties p ON p.organization_id = u.organization_id AND p.id = u.property_id
           WHERE t.organization_id = $1 AND t.tenant_user_id = $2 AND t.status = 'active'
           ORDER BY t.created_at DESC
           LIMIT 1`,
          [actor.organizationId, actor.userId]
        );
        const tRow = tRes.rows[0];
        if (tRow) {
          tenancy = {
            propertyId: tRow.property_id,
            unitId: tRow.unit_id,
            propertyCode: tRow.property_code,
            unitCode: tRow.unit_code
          };
        }
      }
      return { complaint, tenancy };
    });
    activeComplaint = resolvedCtx.complaint;
    activeTenancy = resolvedCtx.tenancy;
  }

  // 2. Modular responsibility routing, untrusted input wrapping & deterministic safety classification
  const allowedTools = [...ROLE_TOOL_ALLOWLIST[actor.role]];
  const selection = selectAgentHandler({
    actor,
    userMessage: req.userMessage,
    uploadedDocuments: req.uploadedDocuments,
    language,
    allowedTools,
    activeComplaint,
    activeTenancy
  });

  // 3. Persist initial agent_runs record (structured decision summary only; NEVER private reasoning)
  const runIdemKey = req.idempotencyKey ?? `run:${correlationId}`;
  const runRow = await req.executor.query<{ id: string }>(
    `INSERT INTO public.agent_runs (
       organization_id, complaint_id, conversation_id, actor_user_id, handler,
       model_name, policy_version, status, decision_summary, correlation_id, idempotency_key
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8::jsonb, $9, $10)
     RETURNING id`,
    [
      actor.organizationId,
      req.complaintId ?? null,
      req.conversationId ?? null,
      actor.userId,
      selection.handler,
      req.modelClient.modelName,
      AUTONOMY_POLICY_VERSION,
      JSON.stringify({
        handler: selection.handler,
        injectionDetected: selection.injection.detected,
        emergencyDetected: selection.safety.isEmergency
      }),
      correlationId,
      runIdemKey
    ]
  );
  const runId = runRow.rows[0]!.id;

  const finalizeRun = async (params: {
    status: MasterAgentResult['status'];
    reply: string;
    escalated: boolean;
    needsFollowUpQuestion: boolean;
    unverifiedClaimBlocked: boolean;
    toolOutcomes: readonly ExecutedToolOutcomeSummary[];
    toolResultMeta: readonly MasterAgentResult['toolOutcomes'][number][];
    stepsUsed: number;
    inputTokens: number;
    outputTokens: number;
    stopReason: string;
  }): Promise<MasterAgentResult> => {
    const safeReply = redactSecrets(params.reply, runtimeSecrets);
    const estimatedCostUsd = estimateGeminiCostUsd(
      req.modelClient.modelName,
      params.inputTokens,
      params.outputTokens
    );

    const decisionSummary: Record<string, unknown> = {
      handler: selection.handler,
      policyVersion: AUTONOMY_POLICY_VERSION,
      stopReason: params.stopReason,
      escalated: params.escalated,
      needsFollowUpQuestion: params.needsFollowUpQuestion,
      unverifiedClaimBlocked: params.unverifiedClaimBlocked,
      promptInjectionDetected: selection.injection.detected,
      injectionCategories: selection.injection.categories,
      emergencyTriggers: selection.safety.hazardTriggers,
      toolOutcomeCount: params.toolResultMeta.length,
      succeededTools: params.toolResultMeta
        .filter((t) => t.status === 'succeeded')
        .map((t) => t.toolName),
      deniedTools: params.toolResultMeta
        .filter((t) => t.status === 'denied')
        .map((t) => `${t.toolName}:${t.reasonCode}`)
    };
    assertNoForbiddenKeys(decisionSummary, 'agent_runs.decision_summary');

    await req.executor.query(
      `UPDATE public.agent_runs
       SET status = $1,
           decision_summary = $2::jsonb,
           steps_used = $3,
           tokens_input = $4,
           tokens_output = $5,
           completed_at = now()
       WHERE id = $6 AND organization_id = $7`,
      [
        params.status,
        JSON.stringify(decisionSummary),
        params.stepsUsed,
        params.inputTokens,
        params.outputTokens,
        runId,
        actor.organizationId
      ]
    );

    await req.executor.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, policy_version, correlation_id, metadata
       ) VALUES ($1, $2, 'agent', 'agent.run.completed', 'agent_run', $3, $4, $5, $6, $7::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        runId,
        params.status === 'completed'
          ? 'succeeded'
          : params.status === 'escalated'
            ? 'escalated'
            : params.status === 'halted'
              ? 'denied'
              : 'failed',
        AUTONOMY_POLICY_VERSION,
        correlationId,
        JSON.stringify({
          handler: selection.handler,
          stopReason: params.stopReason,
          promptInjectionDetected: selection.injection.detected,
          unverifiedClaimBlocked: params.unverifiedClaimBlocked
        })
      ]
    );

    if (verifiedConversationId && safeReply.trim()) {
      await req.executor.query(
        `INSERT INTO public.conversation_messages (
           organization_id, conversation_id, sender_user_id, sender_role, body
         ) VALUES ($1, $2, NULL, 'agent', $3)`,
        [actor.organizationId, verifiedConversationId, safeReply.trim().slice(0, 4000)]
      );
      const createdComplaintId = params.toolResultMeta.find(
        (t) => t.toolName === 'create_complaint' && t.status === 'succeeded'
      )?.entityIds[0];
      if (createdComplaintId) {
        await req.executor.query(
          `UPDATE public.conversations
           SET complaint_id = $1, updated_at = now()
           WHERE id = $2 AND organization_id = $3 AND complaint_id IS NULL`,
          [createdComplaintId, verifiedConversationId, actor.organizationId]
        );
      }
    }

    return {
      runId,
      correlationId,
      status: params.status,
      handler: selection.handler,
      mode: req.modelClient.mode,
      modelName: req.modelClient.modelName,
      policyVersion: AUTONOMY_POLICY_VERSION,
      reply: safeReply,
      escalated: params.escalated,
      needsFollowUpQuestion: params.needsFollowUpQuestion,
      unverifiedClaimBlocked: params.unverifiedClaimBlocked,
      promptInjectionDetected: selection.injection.detected,
      toolOutcomes: params.toolResultMeta,
      usage: {
        stepsUsed: params.stepsUsed,
        inputTokens: params.inputTokens,
        outputTokens: params.outputTokens,
        estimatedCostUsd
      }
    };
  };

  // 4. Deterministic emergency short-circuit (NEVER rely on autonomous LLM diagnosis or delay emergency help!)
  if (selection.safety.isEmergency) {
    let emergencyContactLine = '';
    const contacts = await req.executor.asActor(actor.userId, async (tx) => {
      const res = await tx.query<{
        property_code: string;
        emergency_contact_name: string | null;
        emergency_contact_phone: string | null;
      }>(
        `SELECT property_code, emergency_contact_name, emergency_contact_phone
         FROM public.properties
         WHERE organization_id = $1
         LIMIT 1`,
        [actor.organizationId]
      );
      return res.rows[0] ?? null;
    });
    if (contacts?.emergency_contact_phone) {
      emergencyContactLine =
        language === 'de'
          ? ` Objektspezifischer Notdienst (${contacts.property_code}): ${contacts.emergency_contact_name ?? 'Notdienst'} (${contacts.emergency_contact_phone}).`
          : ` Property emergency contact (${contacts.property_code}): ${contacts.emergency_contact_name ?? 'On-call'} (${contacts.emergency_contact_phone}).`;
    }

    const safetyReply =
      (language === 'de' ? selection.safety.safetyMessageDe! : selection.safety.safetyMessageEn!) +
      emergencyContactLine;

    return finalizeRun({
      status: 'escalated',
      reply: safetyReply,
      escalated: true,
      needsFollowUpQuestion: false,
      unverifiedClaimBlocked: false,
      toolOutcomes: [],
      toolResultMeta: [],
      stepsUsed: 0,
      inputTokens: 0,
      outputTokens: 0,
      stopReason: 'DETERMINISTIC_EMERGENCY_ESCALATION'
    });
  }

  // 5. Kill switch pre-check (fail closed)
  const switches = req.foundation.killSwitches.getState();
  if (switches.autonomy || switches.ai) {
    const haltReply =
      language === 'de'
        ? 'Die automatisierte KI-Bearbeitung ist derzeit aus Sicherheitsgründen pausiert. Ihr Anliegen wurde nicht automatisch ausgeführt; bitte wenden Sie sich direkt an Ihre Hausverwaltung.'
        : 'Automated AI processing is currently paused by an operational kill switch. No automated action was taken; please contact your property manager directly.';
    return finalizeRun({
      status: 'halted',
      reply: haltReply,
      escalated: true,
      needsFollowUpQuestion: false,
      unverifiedClaimBlocked: false,
      toolOutcomes: [],
      toolResultMeta: [],
      stepsUsed: 0,
      inputTokens: 0,
      outputTokens: 0,
      stopReason: switches.autonomy ? 'KILL_SWITCH_AUTONOMY' : 'KILL_SWITCH_AI'
    });
  }

  // 6. Audit elevated/critical prompt injection detection immediately
  if (selection.injection.detected) {
    await req.executor.query(
      `INSERT INTO public.audit_events (
         organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
         outcome, policy_version, correlation_id, metadata
       ) VALUES ($1, $2, 'system', 'security.prompt_injection_detected', 'agent_run', $3, 'denied', $4, $5, $6::jsonb)`,
      [
        actor.organizationId,
        actor.userId,
        runId,
        AUTONOMY_POLICY_VERSION,
        correlationId,
        JSON.stringify({
          riskLevel: selection.injection.riskLevel,
          categories: selection.injection.categories
        })
      ]
    );
  }

  // 7. Single bounded master tool-calling loop (preserving prior conversation turns across interruptions)
  const functionDeclarations = buildFunctionDeclarationsForRole(actor.role);
  const currentUserParts = selection.wrappedInputBlocks.map((text) => ({ text }));
  const contents: Content[] = priorHistoryContents.map((entry) => ({
    role: entry.role,
    parts: [...(entry.parts ?? [])]
  }));
  const lastHistory = contents.at(-1);
  if (lastHistory && lastHistory.role === 'user') {
    lastHistory.parts = [...(lastHistory.parts ?? []), ...currentUserParts];
  } else {
    contents.push({
      role: 'user',
      parts: currentUserParts
    });
  }

  const startedAt = Date.now();
  let stepsUsed = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  const toolOutcomes: ExecutedToolOutcomeSummary[] = [];
  const toolResultMeta: MasterAgentResult['toolOutcomes'][number][] = [];
  let needsFollowUpQuestion = false;
  let escalated = false;

  try {
    while (stepsUsed < maxSteps) {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) {
        return finalizeRun({
          status: 'escalated',
          reply:
            language === 'de'
              ? 'Die Bearbeitung hat das Zeitlimit überschritten und wurde sicher abgebrochen. Es wurden keine unbestätigten Aktionen ausgeführt.'
              : 'Processing reached the safety time limit and stopped cleanly. No unverified actions were completed; a manager can follow up.',
          escalated: true,
          needsFollowUpQuestion: false,
          unverifiedClaimBlocked: false,
          toolOutcomes,
          toolResultMeta,
          stepsUsed,
          inputTokens,
          outputTokens,
          stopReason: 'TIMEOUT_BOUND_REACHED'
        });
      }

      stepsUsed += 1;
      const turn = await req.modelClient.generateTurn({
        systemInstruction: selection.systemInstruction,
        contents,
        functionDeclarations,
        maxOutputTokens: maxOutputTokensPerTurn,
        abortSignal: AbortSignal.timeout(remainingMs)
      });

      inputTokens += turn.usage.inputTokens;
      outputTokens += turn.usage.outputTokens;
      const currentCostUsd = estimateGeminiCostUsd(req.modelClient.modelName, inputTokens, outputTokens);

      if (inputTokens + outputTokens > maxTotalTokens || currentCostUsd > maxEstimatedCostUsd) {
        return finalizeRun({
          status: 'halted',
          reply:
            language === 'de'
              ? 'Das Token- oder Kostenbudget für diesen Vorgang wurde erreicht. Die Anfrage wurde sicher an die Hausverwaltung eskaliert.'
              : 'The token or cost safety budget for this run was reached. Your request has been escalated to your property manager.',
          escalated: true,
          needsFollowUpQuestion: false,
          unverifiedClaimBlocked: false,
          toolOutcomes,
          toolResultMeta,
          stepsUsed,
          inputTokens,
          outputTokens,
          stopReason:
            currentCostUsd > maxEstimatedCostUsd ? 'COST_BUDGET_EXCEEDED' : 'TOKEN_BUDGET_EXCEEDED'
        });
      }

      // Final model text turn (no further function calls requested)
      if (turn.functionCalls.length === 0) {
        const rawReply = turn.text.trim();
        if (!rawReply) {
          return finalizeRun({
            status: 'failed',
            reply:
              language === 'de'
                ? 'Ich konnte keine verlässliche Antwort erzeugen. Bitte beschreiben Sie Ihr Anliegen erneut oder kontaktieren Sie Ihre Hausverwaltung.'
                : 'I could not generate a verified response. Please clarify your request or contact your property manager.',
            escalated: true,
            needsFollowUpQuestion: true,
            unverifiedClaimBlocked: false,
            toolOutcomes,
            toolResultMeta,
            stepsUsed,
            inputTokens,
            outputTokens,
            stopReason: 'EMPTY_MODEL_RESPONSE'
          });
        }

        const grounding = verifyNoUnverifiedSuccessClaims(
          rawReply,
          toolOutcomes,
          language,
          activeComplaint ? [activeComplaint.referenceCode] : []
        );
        return finalizeRun({
          status: grounding.unverifiedClaimBlocked
            ? 'escalated'
            : escalated
              ? 'escalated'
              : 'completed',
          reply: grounding.safeReply,
          escalated: escalated || grounding.unverifiedClaimBlocked,
          needsFollowUpQuestion,
          unverifiedClaimBlocked: grounding.unverifiedClaimBlocked,
          toolOutcomes,
          toolResultMeta,
          stepsUsed,
          inputTokens,
          outputTokens,
          stopReason: grounding.unverifiedClaimBlocked
            ? 'UNVERIFIED_SUCCESS_CLAIM_BLOCKED'
            : 'MODEL_FINAL_RESPONSE'
        });
      }

      // Gemini authenticates subsequent tool turns using the original signed model parts.
      contents.push(turn.modelContent ?? {
        role: 'model',
        parts: turn.functionCalls.map((call) => ({
          functionCall: {
            id: call.id,
            name: call.name,
            args: call.args
          }
        }))
      });

      // Execute each requested tool call sequentially through guarded policy + RLS + audit
      const responseParts: NonNullable<Content['parts']> = [];
      for (const call of turn.functionCalls) {
        const result: GuardedToolResult = await executeGuardedTool(
          {
            executor: req.executor,
            foundation: req.foundation,
            actor,
            agentRunId: runId,
            correlationId,
            stepNumber: stepsUsed,
            runtimeSecrets,
            isEmergencyContext: selection.safety.isEmergency
          },
          call.name,
          call.args
        );

        toolOutcomes.push({
          toolName: result.toolName,
          status: result.status,
          referenceCodes: result.referenceCodes,
          entityIds: result.entityIds
        });
        toolResultMeta.push({
          toolName: result.toolName,
          status: result.status,
          reasonCode: result.reasonCode,
          referenceCodes: result.referenceCodes,
          entityIds: result.entityIds
        });

        if (result.toolName === 'request_details' && result.ok) {
          needsFollowUpQuestion = true;
        }
        if (result.policyDecision === 'escalate' || result.toolName === 'request_approval') {
          escalated = true;
        }

        const sanitizedToolPayload = redactSecrets(
          JSON.stringify(
            result.ok
              ? { ok: true, data: result.data ?? {} }
              : { ok: false, reasonCode: result.reasonCode, error: result.error ?? 'Action denied.' }
          ),
          runtimeSecrets
        );

        responseParts.push({
          functionResponse: {
            id: call.id,
            name: call.name,
            response: {
              wrappedOutput: wrapUntrustedInput('tool_result', sanitizedToolPayload)
            }
          }
        });
      }

      contents.push({
        role: 'user',
        parts: responseParts
      });
    }

    // Step limit reached — fail closed & escalate honestly
    return finalizeRun({
      status: 'escalated',
      reply:
        language === 'de'
          ? 'Dieser Vorgang hat die maximale Schrittanzahl erreicht und wurde sicher an die Hausverwaltung weitergeleitet.'
          : 'This request reached the maximum safe step limit and has been escalated to your property manager.',
      escalated: true,
      needsFollowUpQuestion: false,
      unverifiedClaimBlocked: false,
      toolOutcomes,
      toolResultMeta,
      stepsUsed,
      inputTokens,
      outputTokens,
      stopReason: 'MAX_STEPS_EXCEEDED'
    });
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : String(error);
    return finalizeRun({
      status: 'failed',
      reply:
        language === 'de'
          ? 'Die KI-Bearbeitung ist derzeit fehlgeschlagen. Es wurden keine unbestätigten Änderungen vorgenommen; bitte versuchen Sie es erneut oder wenden Sie sich an Ihre Hausverwaltung.'
          : 'AI processing failed closed and could not complete your request. No unverified changes were made; please retry or contact your property manager.',
      escalated: true,
      needsFollowUpQuestion: false,
      unverifiedClaimBlocked: false,
      toolOutcomes,
      toolResultMeta,
      stepsUsed,
      inputTokens,
      outputTokens,
      stopReason: `MODEL_ERROR:${redactSecrets(errMessage, runtimeSecrets).slice(0, 120)}`
    });
  }
}
