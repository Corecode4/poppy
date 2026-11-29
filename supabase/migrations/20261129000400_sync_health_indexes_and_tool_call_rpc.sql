-- Migration: 20261129000400_sync_health_indexes_and_tool_call_rpc.sql
-- Purpose: Incremental upgrade migration adding atomic tool_call logging RPC,
--          composite reconciliation indexes, and security_invoker enforcement on operational views.

CREATE INDEX IF NOT EXISTS idx_outbox_org_status_created
  ON public.transactional_outbox (organization_id, status, created_at);

CREATE INDEX IF NOT EXISTS idx_tool_calls_org_run
  ON public.tool_calls (organization_id, agent_run_id, created_at);

-- Enforce caller RLS on derived views (PostgreSQL 15+ security_invoker).
ALTER VIEW public.v_case_operational_summary SET (security_invoker = true);
ALTER VIEW public.v_data_sync_health SET (security_invoker = true);

-- Atomic coupled write for tool execution intent + result + append-only audit record.
CREATE OR REPLACE FUNCTION public.record_tool_call_atomic(
  p_organization_id uuid,
  p_agent_run_id uuid,
  p_actor_user_id uuid,
  p_tool_name text,
  p_action_intent jsonb,
  p_policy_decision text,
  p_policy_reason_code text,
  p_execution_status text,
  p_result_summary jsonb,
  p_correlation_id text,
  p_idempotency_key text,
  p_external_reference text DEFAULT NULL
)
RETURNS TABLE (
  tool_call_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_id uuid;
  v_new_id uuid;
BEGIN
  IF public.current_actor_id() IS NOT NULL AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch'
      USING ERRCODE = '42501';
  END IF;

  SELECT tc.id INTO v_existing_id
  FROM public.tool_calls tc
  WHERE tc.organization_id = p_organization_id
    AND tc.idempotency_key = p_idempotency_key;

  IF FOUND THEN
    RETURN QUERY SELECT v_existing_id, true;
    RETURN;
  END IF;

  INSERT INTO public.tool_calls (
    organization_id, agent_run_id, tool_name, action_intent,
    policy_decision, policy_reason_code, execution_status,
    result_summary, external_reference, correlation_id, idempotency_key,
    completed_at
  ) VALUES (
    p_organization_id, p_agent_run_id, p_tool_name, COALESCE(p_action_intent, '{}'::jsonb),
    p_policy_decision, p_policy_reason_code, p_execution_status,
    COALESCE(p_result_summary, '{}'::jsonb), p_external_reference, p_correlation_id, p_idempotency_key,
    CASE WHEN p_execution_status IN ('succeeded', 'denied', 'failed') THEN now() ELSE NULL END
  )
  RETURNING id INTO v_new_id;

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, 'agent', 'tool.' || p_tool_name, 'tool_call', v_new_id,
    CASE
      WHEN p_policy_decision = 'deny' THEN 'denied'
      WHEN p_policy_decision = 'escalate' THEN 'escalated'
      WHEN p_execution_status = 'succeeded' THEN 'succeeded'
      ELSE 'failed'
    END,
    p_correlation_id, 'audit:tool:' || p_idempotency_key,
    jsonb_build_object(
      'tool_name', p_tool_name,
      'policy_decision', p_policy_decision,
      'policy_reason_code', p_policy_reason_code,
      'execution_status', p_execution_status,
      'external_reference', p_external_reference
    )
  );

  RETURN QUERY SELECT v_new_id, false;
END;
$$;

REVOKE ALL ON FUNCTION
  public.record_tool_call_atomic(uuid, uuid, uuid, text, jsonb, text, text, text, jsonb, text, text, text)
FROM PUBLIC;
