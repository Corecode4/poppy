-- Migration: 20261129000500_intake_triage_policy_and_escalation.sql
-- Purpose: Structured complaint intake, policy_decisions ledger, atomic intake RPC
--          (complaint + status_events + policy_decisions + attachments + escalation approval + audit + outbox),
--          and security_invoker operational triage queue view.

-- ---------------------------------------------------------------------------
-- 1. Policy Decisions Table (authoritative triage & SLA audit per complaint)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.policy_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid NOT NULL,
  policy_id uuid,
  policy_version text NOT NULL,
  route text NOT NULL CHECK (route IN ('emergency', 'urgent', 'routine')),
  category text NOT NULL
    CHECK (category IN ('water_leak', 'heating', 'electrical', 'locks', 'appliances', 'general_maintenance', 'emergency_hazard')),
  urgency text NOT NULL CHECK (urgency IN ('emergency', 'urgent', 'routine')),
  suggested_trade text NOT NULL
    CHECK (suggested_trade IN ('plumbing', 'heating_hvac', 'electrical', 'locks_security', 'appliances', 'general_maintenance')),
  sla_due_at timestamptz NOT NULL,
  facts_sufficient_for_dispatch boolean NOT NULL DEFAULT false,
  missing_fields text[] NOT NULL DEFAULT '{}',
  hazard_triggers text[] NOT NULL DEFAULT '{}',
  escalation_required boolean NOT NULL DEFAULT false,
  decision_payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (decision_payload ?| ARRAY['reasoning', 'chain_of_thought', 'hidden_reasoning', 'private_reasoning'])),
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, policy_id)
    REFERENCES public.policies(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_policy_decisions_org_complaint
  ON public.policy_decisions (organization_id, complaint_id, created_at DESC);

GRANT SELECT, INSERT ON public.policy_decisions TO poppy_authenticated;
ALTER TABLE public.policy_decisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_decisions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS policy_decisions_select_scoped ON public.policy_decisions;
CREATE POLICY policy_decisions_select_scoped ON public.policy_decisions
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    OR public.is_assigned_contractor_for_complaint(organization_id, complaint_id)
  );

DROP POLICY IF EXISTS policy_decisions_insert_manager ON public.policy_decisions;
CREATE POLICY policy_decisions_insert_manager ON public.policy_decisions
  FOR INSERT TO poppy_authenticated
  WITH CHECK (public.is_org_manager(organization_id));

-- ---------------------------------------------------------------------------
-- 2. Atomic Structured Intake RPC (Complaint + Status + Policy Decision + Optional Photo + Escalation + Audit + Outbox)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.intake_complaint_atomic(
  p_organization_id uuid,
  p_actor_user_id uuid,
  p_property_id uuid,
  p_unit_id uuid,
  p_tenancy_id uuid,
  p_tenant_user_id uuid,
  p_reference_code text,
  p_channel text,
  p_language text,
  p_category text,
  p_urgency text,
  p_route text,
  p_initial_status text,
  p_suggested_trade text,
  p_title text,
  p_description text,
  p_onset_description text,
  p_location_in_unit text,
  p_access_preferences text,
  p_duplicate_of_complaint_id uuid,
  p_policy_id uuid,
  p_policy_version text,
  p_sla_due_at timestamptz,
  p_facts_sufficient boolean,
  p_missing_fields text[],
  p_hazard_triggers text[],
  p_escalation_required boolean,
  p_decision_payload jsonb,
  p_idempotency_key text,
  p_correlation_id text,
  p_photo_storage_path text DEFAULT NULL,
  p_photo_mime_type text DEFAULT NULL,
  p_photo_byte_size integer DEFAULT NULL,
  p_photo_sha256_hex text DEFAULT NULL
)
RETURNS TABLE (
  complaint_id uuid,
  policy_decision_id uuid,
  status text,
  version integer,
  outbox_event_id uuid,
  escalation_approval_id uuid,
  attachment_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_actor_type text;
  v_existing public.complaints%ROWTYPE;
  v_existing_pd uuid;
  v_existing_outbox uuid;
  v_existing_approval uuid;
  v_existing_attachment uuid;
  v_complaint_id uuid;
  v_policy_decision_id uuid;
  v_outbox_id uuid;
  v_approval_id uuid;
  v_attachment_id uuid;
  v_outbox_event_name text;
BEGIN
  IF public.current_actor_id() IS NOT NULL AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_actor_role
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_user_id
    AND m.status = 'active';

  IF v_actor_role IS NULL THEN
    RAISE EXCEPTION 'Unauthorized: actor does not belong to organization %', p_organization_id
      USING ERRCODE = '42501';
  END IF;

  IF v_actor_role = 'contractor' THEN
    RAISE EXCEPTION 'Forbidden: contractors cannot submit tenant intake complaints'
      USING ERRCODE = '42501';
  END IF;

  IF v_actor_role = 'tenant' AND p_tenant_user_id <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: tenant cannot file a complaint for another tenant'
      USING ERRCODE = '42501';
  END IF;

  v_actor_type := CASE WHEN v_actor_role IN ('owner', 'manager') THEN 'manager' ELSE 'tenant' END;

  -- Idempotency check
  SELECT * INTO v_existing
  FROM public.complaints c
  WHERE c.organization_id = p_organization_id
    AND c.idempotency_key = p_idempotency_key;

  IF FOUND THEN
    SELECT pd.id INTO v_existing_pd
    FROM public.policy_decisions pd
    WHERE pd.organization_id = p_organization_id AND pd.idempotency_key = ('pd:' || p_idempotency_key);

    SELECT o.id INTO v_existing_outbox
    FROM public.transactional_outbox o
    WHERE o.organization_id = p_organization_id AND o.idempotency_key = ('intake:' || p_idempotency_key);

    SELECT a.id INTO v_existing_approval
    FROM public.approvals a
    WHERE a.organization_id = p_organization_id AND a.complaint_id = v_existing.id
    ORDER BY a.created_at DESC LIMIT 1;

    SELECT att.id INTO v_existing_attachment
    FROM public.attachments att
    WHERE att.organization_id = p_organization_id AND att.complaint_id = v_existing.id
    ORDER BY att.created_at DESC LIMIT 1;

    RETURN QUERY SELECT
      v_existing.id, v_existing_pd, v_existing.status, v_existing.version,
      v_existing_outbox, v_existing_approval, v_existing_attachment, true;
    RETURN;
  END IF;

  -- Verify tenancy binding for tenants
  IF v_actor_role = 'tenant' AND NOT EXISTS (
    SELECT 1 FROM public.tenancies t
    WHERE t.organization_id = p_organization_id
      AND t.unit_id = p_unit_id
      AND t.tenant_user_id = p_actor_user_id
      AND t.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Forbidden: tenant has no active tenancy for unit %', p_unit_id
      USING ERRCODE = '42501';
  END IF;

  -- Verify duplicate link (if supplied) belongs to same org and unit (link, never silently merge)
  IF p_duplicate_of_complaint_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.complaints dup
    WHERE dup.organization_id = p_organization_id
      AND dup.id = p_duplicate_of_complaint_id
      AND dup.unit_id = p_unit_id
  ) THEN
    RAISE EXCEPTION 'Invalid duplicate link: referenced complaint not found in same unit/organization'
      USING ERRCODE = '23503';
  END IF;

  -- 1. Complaint record
  INSERT INTO public.complaints (
    organization_id, reference_code, property_id, unit_id, tenancy_id, tenant_user_id,
    duplicate_of_complaint_id, channel, language, category, urgency, status,
    title, description, onset_description, location_in_unit, access_preferences,
    sla_due_at, idempotency_key
  ) VALUES (
    p_organization_id, p_reference_code, p_property_id, p_unit_id, p_tenancy_id, p_tenant_user_id,
    p_duplicate_of_complaint_id, p_channel, p_language, p_category, p_urgency, p_initial_status,
    p_title, p_description, p_onset_description, p_location_in_unit, p_access_preferences,
    p_sla_due_at, p_idempotency_key
  )
  RETURNING id INTO v_complaint_id;

  -- 2. Policy decision record
  INSERT INTO public.policy_decisions (
    organization_id, complaint_id, policy_id, policy_version, route, category, urgency,
    suggested_trade, sla_due_at, facts_sufficient_for_dispatch, missing_fields,
    hazard_triggers, escalation_required, decision_payload, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, v_complaint_id, p_policy_id, p_policy_version, p_route, p_category, p_urgency,
    p_suggested_trade, p_sla_due_at, p_facts_sufficient, COALESCE(p_missing_fields, '{}'),
    COALESCE(p_hazard_triggers, '{}'), p_escalation_required, COALESCE(p_decision_payload, '{}'::jsonb),
    p_correlation_id, 'pd:' || p_idempotency_key
  )
  RETURNING id INTO v_policy_decision_id;

  -- 3. Optional private photo attachment metadata
  IF p_photo_storage_path IS NOT NULL THEN
    INSERT INTO public.attachments (
      organization_id, complaint_id, uploaded_by, storage_bucket, storage_path,
      mime_type, byte_size, sha256_hex, purpose
    ) VALUES (
      p_organization_id, v_complaint_id, p_actor_user_id, 'poppy-private-evidence',
      p_photo_storage_path, p_photo_mime_type, p_photo_byte_size, p_photo_sha256_hex, 'intake_evidence'
    )
    RETURNING id INTO v_attachment_id;
  END IF;

  -- 4. Status history event
  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, 'complaint', v_complaint_id, NULL, p_initial_status,
    p_actor_user_id, v_actor_type,
    CASE
      WHEN p_route = 'emergency' THEN 'Emergency hazard intake escalated immediately'
      WHEN p_duplicate_of_complaint_id IS NOT NULL THEN 'Complaint linked to existing open case'
      WHEN NOT p_facts_sufficient THEN 'Complaint intake saved awaiting required facts before dispatch'
      ELSE 'Complaint triaged and queued for contractor dispatch'
    END,
    p_correlation_id, 'status:intake:' || p_idempotency_key
  );

  -- 5. Escalation approval record when emergency or escalation required
  IF p_escalation_required THEN
    INSERT INTO public.approvals (
      organization_id, complaint_id, approval_type, status,
      requested_by_user_id, request_summary
    ) VALUES (
      p_organization_id, v_complaint_id,
      CASE WHEN p_route = 'emergency' THEN 'emergency_override' ELSE 'manual_escalation' END,
      'pending', p_actor_user_id,
      CASE
        WHEN p_route = 'emergency' THEN 'Immediate emergency hazard reported (' || array_to_string(COALESCE(p_hazard_triggers, '{}'), ', ') || '); safety guidance issued.'
        ELSE 'Complaint intake requires manager review before dispatch.'
      END
    )
    RETURNING id INTO v_approval_id;
  END IF;

  -- 6. Append-only audit event
  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, policy_version, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, v_actor_type, 'complaint.intake', 'complaint', v_complaint_id,
    CASE WHEN p_escalation_required THEN 'escalated' ELSE 'succeeded' END,
    p_policy_version, p_correlation_id, 'audit:intake:' || p_idempotency_key,
    jsonb_build_object(
      'reference_code', p_reference_code,
      'route', p_route,
      'category', p_category,
      'urgency', p_urgency,
      'status', p_initial_status,
      'facts_sufficient', p_facts_sufficient,
      'duplicate_linked', p_duplicate_of_complaint_id IS NOT NULL,
      'has_photo', v_attachment_id IS NOT NULL,
      'sla_due_at', p_sla_due_at
    )
  );

  -- 7. Transactional outbox event
  v_outbox_event_name := CASE
    WHEN p_route = 'emergency' THEN 'complaint.emergency_escalated'
    WHEN p_facts_sufficient THEN 'complaint.ready_for_dispatch'
    ELSE 'complaint.intake_incomplete'
  END;

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, v_outbox_event_name, 'complaint', v_complaint_id,
    'intake:' || p_idempotency_key, p_correlation_id,
    jsonb_build_object(
      'complaintId', v_complaint_id,
      'policyDecisionId', v_policy_decision_id,
      'referenceCode', p_reference_code,
      'route', p_route,
      'category', p_category,
      'urgency', p_urgency,
      'suggestedTrade', p_suggested_trade,
      'status', p_initial_status,
      'slaDueAt', p_sla_due_at,
      'factsSufficient', p_facts_sufficient,
      'duplicateOfComplaintId', p_duplicate_of_complaint_id,
      'escalationApprovalId', v_approval_id
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT
    v_complaint_id, v_policy_decision_id, p_initial_status, 1,
    v_outbox_id, v_approval_id, v_attachment_id, false;
END;
$$;

REVOKE ALL ON FUNCTION public.intake_complaint_atomic(
  uuid, uuid, uuid, uuid, uuid, uuid, text, text, text, text, text, text, text, text,
  text, text, text, text, text, uuid, uuid, text, timestamptz, boolean, text[], text[],
  boolean, jsonb, text, text, text, text, integer, text
) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.intake_complaint_atomic(
  uuid, uuid, uuid, uuid, uuid, uuid, text, text, text, text, text, text, text, text,
  text, text, text, text, text, uuid, uuid, text, timestamptz, boolean, text[], text[],
  boolean, jsonb, text, text, text, text, integer, text
) TO poppy_authenticated;

-- ---------------------------------------------------------------------------
-- 3. Committed Tenant & Manager Intake Triage View (RLS enforced via security_invoker)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_intake_triage_queue
WITH (security_invoker = true) AS
SELECT
  c.organization_id,
  c.id AS complaint_id,
  c.reference_code,
  c.status,
  c.category,
  c.urgency,
  c.language,
  c.title,
  c.onset_description,
  c.location_in_unit,
  c.access_preferences,
  c.duplicate_of_complaint_id,
  c.sla_due_at,
  c.version,
  p.property_code,
  p.name AS property_name,
  p.emergency_contact_name,
  p.emergency_contact_phone,
  u.unit_code,
  c.tenant_user_id,
  pd.route AS policy_route,
  pd.policy_version,
  pd.suggested_trade,
  pd.facts_sufficient_for_dispatch,
  pd.missing_fields,
  pd.hazard_triggers,
  pd.escalation_required,
  (
    SELECT count(*)::integer FROM public.attachments att
    WHERE att.organization_id = c.organization_id AND att.complaint_id = c.id
  ) AS attachment_count,
  c.created_at,
  c.updated_at
FROM public.complaints c
JOIN public.properties p
  ON p.organization_id = c.organization_id AND p.id = c.property_id
JOIN public.units u
  ON u.organization_id = c.organization_id AND u.id = c.unit_id
LEFT JOIN LATERAL (
  SELECT *
  FROM public.policy_decisions d
  WHERE d.organization_id = c.organization_id AND d.complaint_id = c.id
  ORDER BY d.created_at DESC
  LIMIT 1
) pd ON true;

GRANT SELECT ON public.v_intake_triage_queue TO poppy_authenticated;
