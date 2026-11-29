-- Migration: 20261129000800_verification_closure_and_operational_reports.sql
-- Purpose: Prompt 08A (Non-Financial Scope) — Physical completion verification,
--          premature closure prevention, reopen/dispute atomic handling,
--          atomic case closure summaries (dates, actions, evidence references),
--          and real-database manager operational reports (open cases, resolution time, SLA, exceptions).
-- Scope note: Financing, invoicing, payment execution, and accounting exports remain
--             explicitly deferred per owner directive (FEATURE_FINANCE_MODULE=false).

-- ---------------------------------------------------------------------------
-- 1. Case Closure Summaries (Non-Financial Authoritative Record)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.case_closure_summaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid NOT NULL,
  work_order_id uuid,
  verification_pathway text NOT NULL
    CHECK (verification_pathway IN ('tenant_confirmed', 'approved_manager_exception')),
  tenant_feedback_id uuid REFERENCES public.case_feedback(id) ON DELETE SET NULL,
  exception_approval_id uuid REFERENCES public.approvals(id) ON DELETE SET NULL,
  opened_at timestamptz NOT NULL,
  contractor_completed_at timestamptz,
  verified_at timestamptz NOT NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  resolution_duration_minutes integer NOT NULL CHECK (resolution_duration_minutes >= 0),
  sla_due_at timestamptz,
  sla_met boolean,
  summary_text text NOT NULL CHECK (length(trim(summary_text)) BETWEEN 5 AND 4000),
  actions_timeline jsonb NOT NULL DEFAULT '[]'::jsonb,
  evidence_references jsonb NOT NULL DEFAULT '[]'::jsonb,
  finance_scope_status text NOT NULL DEFAULT 'deferred_by_owner'
    CHECK (finance_scope_status = 'deferred_by_owner'),
  closed_by_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  superseded_at timestamptz,
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (verification_pathway = 'tenant_confirmed' AND tenant_feedback_id IS NOT NULL)
    OR (verification_pathway = 'approved_manager_exception' AND exception_approval_id IS NOT NULL)
  ),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

-- At most ONE active (non-superseded) closure summary per complaint
CREATE UNIQUE INDEX IF NOT EXISTS idx_case_closure_summaries_active_complaint
  ON public.case_closure_summaries (organization_id, complaint_id)
  WHERE superseded_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_case_closure_summaries_org_closed
  ON public.case_closure_summaries (organization_id, closed_at DESC);

GRANT SELECT, INSERT, UPDATE ON public.case_closure_summaries TO poppy_authenticated;
ALTER TABLE public.case_closure_summaries ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_closure_summaries FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS case_closure_summaries_select_scoped ON public.case_closure_summaries;
CREATE POLICY case_closure_summaries_select_scoped ON public.case_closure_summaries
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    OR public.is_assigned_contractor_for_complaint(organization_id, complaint_id)
  );

DROP POLICY IF EXISTS case_closure_summaries_write_manager ON public.case_closure_summaries;
CREATE POLICY case_closure_summaries_write_manager ON public.case_closure_summaries
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- ---------------------------------------------------------------------------
-- 2. Atomic RPC: Close Verified Complaint with Non-Financial Summary, Notification & Audit
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.close_complaint_atomic(
  p_organization_id uuid,
  p_complaint_id uuid,
  p_actor_user_id uuid,
  p_expected_version integer,
  p_summary_note text,
  p_exception_approval_id uuid DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_correlation_id text DEFAULT 'corr-closure'
)
RETURNS TABLE (
  closure_summary_id uuid,
  complaint_id uuid,
  complaint_status text,
  complaint_version integer,
  verification_pathway text,
  resolution_duration_minutes integer,
  sla_met boolean,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_idem text;
  v_existing public.case_closure_summaries%ROWTYPE;
  v_complaint public.complaints%ROWTYPE;
  v_from_status text;
  v_wo public.work_orders%ROWTYPE;
  v_has_wo boolean := false;
  v_tenant_verify public.case_feedback%ROWTYPE;
  v_has_tenant_verify boolean := false;
  v_latest_reopen timestamptz;
  v_exc_approval public.approvals%ROWTYPE;
  v_has_exc_approval boolean := false;
  v_pathway text;
  v_verified_at timestamptz;
  v_closed_at timestamptz := now();
  v_duration_mins integer;
  v_sla_met boolean;
  v_actions_timeline jsonb;
  v_evidence_refs jsonb;
  v_closure_id uuid;
  v_outbox_id uuid;
  v_existing_outbox uuid;
  v_contractor_user_id uuid;
BEGIN
  IF public.current_actor_id() IS NOT NULL AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_actor_role
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_user_id
    AND m.status = 'active';

  IF v_actor_role IS NULL OR v_actor_role NOT IN ('owner', 'manager') THEN
    RAISE EXCEPTION 'Forbidden: only organization managers or owners can finalize complaint closure'
      USING ERRCODE = '42501';
  END IF;

  v_idem := COALESCE(p_idempotency_key, 'close:' || p_complaint_id::text || ':v' || p_expected_version::text);

  -- Idempotency short-circuit
  SELECT * INTO v_existing
  FROM public.case_closure_summaries ccs
  WHERE ccs.organization_id = p_organization_id
    AND ccs.idempotency_key = v_idem;

  IF FOUND THEN
    SELECT * INTO v_complaint
    FROM public.complaints cmp
    WHERE cmp.organization_id = p_organization_id AND cmp.id = p_complaint_id;

    SELECT o.id INTO v_existing_outbox
    FROM public.transactional_outbox o
    WHERE o.organization_id = p_organization_id
      AND o.idempotency_key = ('outbox:close:' || v_idem);

    RETURN QUERY SELECT
      v_existing.id, v_complaint.id, v_complaint.status, v_complaint.version,
      v_existing.verification_pathway, v_existing.resolution_duration_minutes,
      v_existing.sla_met, v_existing_outbox, true;
    RETURN;
  END IF;

  -- Lock complaint row and verify optimistic concurrency
  SELECT * INTO v_complaint
  FROM public.complaints cmp
  WHERE cmp.organization_id = p_organization_id
    AND cmp.id = p_complaint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Complaint % not found in organization %', p_complaint_id, p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_complaint.version <> p_expected_version THEN
    RAISE EXCEPTION 'Optimistic concurrency conflict on complaint: expected version %, current version %',
      p_expected_version, v_complaint.version
      USING ERRCODE = '40001';
  END IF;

  IF v_complaint.status = 'closed' THEN
    RAISE EXCEPTION 'Complaint % is already closed', p_complaint_id
      USING ERRCODE = '40001';
  END IF;

  -- Look up latest non-cancelled work order (if any)
  SELECT * INTO v_wo
  FROM public.work_orders wo
  WHERE wo.organization_id = p_organization_id
    AND wo.complaint_id = p_complaint_id
    AND wo.status <> 'cancelled'
  ORDER BY wo.created_at DESC
  LIMIT 1
  FOR UPDATE;
  v_has_wo := FOUND;

  -- Check for latest tenant verify_resolution and latest reopen/dispute
  SELECT * INTO v_tenant_verify
  FROM public.case_feedback fb
  WHERE fb.organization_id = p_organization_id
    AND fb.complaint_id = p_complaint_id
    AND fb.action = 'verify_resolution'
  ORDER BY fb.created_at DESC
  LIMIT 1;
  v_has_tenant_verify := FOUND;

  SELECT max(fb.created_at) INTO v_latest_reopen
  FROM public.case_feedback fb
  WHERE fb.organization_id = p_organization_id
    AND fb.complaint_id = p_complaint_id
    AND fb.action = 'reopen';

  -- Check approved exception_closure approval if requested or present
  IF p_exception_approval_id IS NOT NULL THEN
    SELECT * INTO v_exc_approval
    FROM public.approvals a
    WHERE a.organization_id = p_organization_id
      AND a.id = p_exception_approval_id
      AND a.complaint_id = p_complaint_id
      AND a.approval_type = 'exception_closure'
      AND a.status = 'approved';
    v_has_exc_approval := FOUND;
  ELSE
    SELECT * INTO v_exc_approval
    FROM public.approvals a
    WHERE a.organization_id = p_organization_id
      AND a.complaint_id = p_complaint_id
      AND a.approval_type = 'exception_closure'
      AND a.status = 'approved'
    ORDER BY a.decided_at DESC NULLS LAST, a.created_at DESC
    LIMIT 1;
    v_has_exc_approval := FOUND;
  END IF;

  -- Enforce strict physical completion verification (NO silent or premature closure!)
  IF v_has_tenant_verify
     AND (v_latest_reopen IS NULL OR v_tenant_verify.created_at > v_latest_reopen)
     AND (NOT v_has_wo OR (v_wo.completed_at IS NOT NULL AND v_wo.completion_summary IS NOT NULL)) THEN
    v_pathway := 'tenant_confirmed';
    v_verified_at := v_tenant_verify.created_at;
  ELSIF v_has_exc_approval
     AND (v_latest_reopen IS NULL OR COALESCE(v_exc_approval.decided_at, v_exc_approval.created_at) > v_latest_reopen)
     AND (NOT v_has_wo OR v_wo.completed_at IS NOT NULL OR v_complaint.status IN ('awaiting_verification', 'resolved', 'escalated')) THEN
    v_pathway := 'approved_manager_exception';
    v_verified_at := COALESCE(v_exc_approval.decided_at, v_exc_approval.created_at);
  ELSE
    -- Fail closed: distinguish unresolved dispute vs missing completion/verification
    IF v_latest_reopen IS NOT NULL
       AND (NOT v_has_tenant_verify OR v_latest_reopen >= v_tenant_verify.created_at)
       AND (NOT v_has_exc_approval OR v_latest_reopen >= COALESCE(v_exc_approval.decided_at, v_exc_approval.created_at)) THEN
      RAISE EXCEPTION 'Premature closure blocked: an open tenant reopen/dispute exists and must be re-verified or resolved by an approved exception before closure'
        USING ERRCODE = '42501';
    END IF;

    IF v_has_wo AND (v_wo.completed_at IS NULL OR v_wo.completion_summary IS NULL) THEN
      RAISE EXCEPTION 'Premature closure blocked: contractor completion evidence is required before closing complaint'
        USING ERRCODE = '42501';
    END IF;

    RAISE EXCEPTION 'Premature closure blocked: requires tenant completion confirmation or an approved manager exception_closure approval'
      USING ERRCODE = '42501';
  END IF;

  -- Compile authoritative non-financial actions timeline & evidence references from committed DB rows
  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'entityType', se.entity_type,
        'fromStatus', se.from_status,
        'toStatus', se.to_status,
        'actorType', se.actor_type,
        'reason', se.reason,
        'at', se.created_at
      )
      ORDER BY se.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_actions_timeline
  FROM public.status_events se
  WHERE se.organization_id = p_organization_id
    AND (
      (se.entity_type = 'complaint' AND se.entity_id = p_complaint_id)
      OR (v_has_wo AND se.entity_type = 'work_order' AND se.entity_id = v_wo.id)
    );

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'attachmentId', att.id,
        'purpose', att.purpose,
        'mimeType', att.mime_type,
        'byteSize', att.byte_size,
        'storagePath', att.storage_path,
        'sha256Hex', att.sha256_hex,
        'uploadedAt', att.created_at
      )
      ORDER BY att.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_evidence_refs
  FROM public.attachments att
  WHERE att.organization_id = p_organization_id
    AND (att.complaint_id = p_complaint_id OR (v_has_wo AND att.work_order_id = v_wo.id));

  v_duration_mins := GREATEST(0, floor(EXTRACT(EPOCH FROM (v_closed_at - v_complaint.created_at)) / 60.0)::integer);
  v_sla_met := CASE
    WHEN v_complaint.sla_due_at IS NULL THEN NULL
    ELSE v_closed_at <= v_complaint.sla_due_at
  END;

  -- 1. Persist non-financial closure summary
  INSERT INTO public.case_closure_summaries (
    organization_id, complaint_id, work_order_id, verification_pathway,
    tenant_feedback_id, exception_approval_id,
    opened_at, contractor_completed_at, verified_at, closed_at,
    resolution_duration_minutes, sla_due_at, sla_met,
    summary_text, actions_timeline, evidence_references,
    finance_scope_status, closed_by_user_id, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, p_complaint_id,
    CASE WHEN v_has_wo THEN v_wo.id ELSE NULL END,
    v_pathway,
    CASE WHEN v_pathway = 'tenant_confirmed' THEN v_tenant_verify.id ELSE NULL END,
    CASE WHEN v_pathway = 'approved_manager_exception' THEN v_exc_approval.id ELSE NULL END,
    v_complaint.created_at,
    CASE WHEN v_has_wo THEN v_wo.completed_at ELSE NULL END,
    v_verified_at,
    v_closed_at,
    v_duration_mins,
    v_complaint.sla_due_at,
    v_sla_met,
    trim(COALESCE(NULLIF(p_summary_note, ''), 'Verified maintenance case closed.')),
    v_actions_timeline,
    v_evidence_refs,
    'deferred_by_owner',
    p_actor_user_id,
    p_correlation_id,
    v_idem
  )
  RETURNING id INTO v_closure_id;

  -- 2. Transition complaint to closed (and work order to resolved if awaiting_verification)
  v_from_status := v_complaint.status;
  UPDATE public.complaints AS cmp
  SET status = 'closed',
      version = cmp.version + 1,
      updated_at = v_closed_at
  WHERE cmp.organization_id = p_organization_id
    AND cmp.id = p_complaint_id
    AND cmp.version = p_expected_version
  RETURNING * INTO v_complaint;

  IF v_has_wo AND v_wo.status = 'awaiting_verification' THEN
    UPDATE public.work_orders AS wo
    SET status = 'resolved',
        access_instructions_visible = false,
        version = wo.version + 1,
        updated_at = v_closed_at
    WHERE wo.organization_id = p_organization_id AND wo.id = v_wo.id;
  END IF;

  -- 3. Status event
  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, 'complaint', p_complaint_id, v_from_status, 'closed',
    p_actor_user_id, 'manager',
    'Case closed via ' || v_pathway || ': ' || left(trim(COALESCE(p_summary_note, 'Verified closure')), 300),
    p_correlation_id, 'status:close:' || v_idem
  );

  -- 4. Notify tenant (and assigned contractor if present) atomically
  INSERT INTO public.notifications (
    organization_id, recipient_user_id, complaint_id, work_order_id, channel,
    title, body, delivery_status, idempotency_key
  ) VALUES (
    p_organization_id, v_complaint.tenant_user_id, p_complaint_id,
    CASE WHEN v_has_wo THEN v_wo.id ELSE NULL END,
    'in_app',
    'Maintenance case closed (' || v_complaint.reference_code || ')',
    'Your maintenance case has been verified and closed. You can reopen it at any time if the issue recurs.',
    'sent', 'notif:close:tenant:' || v_idem
  );

  IF v_has_wo AND v_wo.assigned_contractor_id IS NOT NULL THEN
    SELECT c.user_id INTO v_contractor_user_id
    FROM public.contractors c
    WHERE c.organization_id = p_organization_id AND c.id = v_wo.assigned_contractor_id;

    IF v_contractor_user_id IS NOT NULL THEN
      INSERT INTO public.notifications (
        organization_id, recipient_user_id, complaint_id, work_order_id, channel,
        title, body, delivery_status, idempotency_key
      ) VALUES (
        p_organization_id, v_contractor_user_id, p_complaint_id, v_wo.id, 'in_app',
        'Work order verified & closed (' || v_complaint.reference_code || ')',
        'Case closure summary recorded (' || v_pathway || ').',
        'sent', 'notif:close:contractor:' || v_idem
      );
    END IF;
  END IF;

  -- 5. Append-only audit event
  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, 'manager', 'complaint.closed', 'complaint', p_complaint_id,
    'succeeded', p_correlation_id, 'audit:close:' || v_idem,
    jsonb_build_object(
      'closure_summary_id', v_closure_id,
      'verification_pathway', v_pathway,
      'resolution_duration_minutes', v_duration_mins,
      'sla_met', v_sla_met,
      'evidence_count', jsonb_array_length(v_evidence_refs),
      'finance_scope', 'deferred_by_owner'
    )
  );

  -- 6. Transactional outbox event
  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'complaint.closed', 'complaint', p_complaint_id,
    'outbox:close:' || v_idem, p_correlation_id,
    jsonb_build_object(
      'organizationId', p_organization_id,
      'complaintId', p_complaint_id,
      'closureSummaryId', v_closure_id,
      'verificationPathway', v_pathway,
      'resolutionDurationMinutes', v_duration_mins,
      'slaMet', v_sla_met
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT
    v_closure_id, v_complaint.id, v_complaint.status, v_complaint.version,
    v_pathway, v_duration_mins, v_sla_met, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Atomic RPC: Reopen / Dispute Case (Supersedes Closure, Escalates, Audits)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.reopen_or_dispute_case_atomic(
  p_organization_id uuid,
  p_complaint_id uuid,
  p_actor_user_id uuid,
  p_expected_version integer,
  p_reason text,
  p_evidence_storage_path text DEFAULT NULL,
  p_evidence_mime_type text DEFAULT NULL,
  p_evidence_byte_size integer DEFAULT NULL,
  p_evidence_sha256_hex text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_correlation_id text DEFAULT 'corr-reopen'
)
RETURNS TABLE (
  feedback_id uuid,
  complaint_id uuid,
  complaint_status text,
  complaint_version integer,
  escalation_approval_id uuid,
  dispute_attachment_id uuid,
  superseded_closure_count integer,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_actor_type text;
  v_idem text;
  v_existing_fb public.case_feedback%ROWTYPE;
  v_complaint public.complaints%ROWTYPE;
  v_wo_id uuid;
  v_from_status text;
  v_fb_id uuid;
  v_approval_id uuid;
  v_attachment_id uuid;
  v_superseded integer := 0;
  v_outbox_id uuid;
  v_existing_outbox uuid;
  v_mgr record;
BEGIN
  IF public.current_actor_id() IS NOT NULL AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch' USING ERRCODE = '42501';
  END IF;

  SELECT m.role INTO v_actor_role
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id
    AND m.user_id = p_actor_user_id
    AND m.status = 'active';

  IF v_actor_role IS NULL OR v_actor_role = 'contractor' THEN
    RAISE EXCEPTION 'Forbidden: only the complaint tenant or organization manager can reopen/dispute a case'
      USING ERRCODE = '42501';
  END IF;

  v_actor_type := CASE WHEN v_actor_role IN ('owner', 'manager') THEN 'manager' ELSE 'tenant' END;
  v_idem := COALESCE(p_idempotency_key, 'reopen:' || p_complaint_id::text || ':v' || p_expected_version::text);

  SELECT * INTO v_existing_fb
  FROM public.case_feedback fb
  WHERE fb.organization_id = p_organization_id
    AND fb.idempotency_key = v_idem;

  IF FOUND THEN
    SELECT * INTO v_complaint FROM public.complaints cmp WHERE cmp.organization_id = p_organization_id AND cmp.id = p_complaint_id;
    SELECT o.id INTO v_existing_outbox FROM public.transactional_outbox o WHERE o.organization_id = p_organization_id AND o.idempotency_key = ('outbox:reopen:' || v_idem);
    SELECT a.id INTO v_approval_id FROM public.approvals a WHERE a.organization_id = p_organization_id AND a.complaint_id = p_complaint_id ORDER BY a.created_at DESC LIMIT 1;
    RETURN QUERY SELECT
      v_existing_fb.id, v_complaint.id, v_complaint.status, v_complaint.version,
      v_approval_id, NULL::uuid, 0, v_existing_outbox, true;
    RETURN;
  END IF;

  SELECT * INTO v_complaint
  FROM public.complaints cmp
  WHERE cmp.organization_id = p_organization_id
    AND cmp.id = p_complaint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Complaint % not found in organization %', p_complaint_id, p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_actor_role = 'tenant' AND v_complaint.tenant_user_id <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: tenant does not own complaint %', p_complaint_id
      USING ERRCODE = '42501';
  END IF;

  IF v_complaint.version <> p_expected_version THEN
    RAISE EXCEPTION 'Optimistic concurrency conflict on complaint: expected version %, current version %',
      p_expected_version, v_complaint.version
      USING ERRCODE = '40001';
  END IF;

  IF length(trim(COALESCE(p_reason, ''))) < 5 THEN
    RAISE EXCEPTION 'Reopen/dispute reason must be at least 5 characters' USING ERRCODE = '22023';
  END IF;

  v_from_status := v_complaint.status;

  SELECT wo.id INTO v_wo_id
  FROM public.work_orders wo
  WHERE wo.organization_id = p_organization_id
    AND wo.complaint_id = p_complaint_id
    AND wo.status <> 'cancelled'
  ORDER BY wo.created_at DESC
  LIMIT 1;

  -- Mark any active closure summaries superseded so the case cannot remain closed
  UPDATE public.case_closure_summaries AS ccs
  SET superseded_at = now()
  WHERE ccs.organization_id = p_organization_id
    AND ccs.complaint_id = p_complaint_id
    AND ccs.superseded_at IS NULL;
  GET DIAGNOSTICS v_superseded = ROW_COUNT;

  -- Optional dispute evidence attachment
  IF p_evidence_storage_path IS NOT NULL THEN
    INSERT INTO public.attachments (
      organization_id, complaint_id, work_order_id, uploaded_by,
      storage_bucket, storage_path, mime_type, byte_size, sha256_hex, purpose
    ) VALUES (
      p_organization_id, p_complaint_id, v_wo_id, p_actor_user_id,
      'poppy-private-evidence', p_evidence_storage_path, p_evidence_mime_type,
      p_evidence_byte_size, p_evidence_sha256_hex, 'dispute_evidence'
    )
    RETURNING id INTO v_attachment_id;
  END IF;

  -- Record authoritative reopen/dispute feedback
  INSERT INTO public.case_feedback (
    organization_id, complaint_id, work_order_id, submitted_by_user_id,
    action, comment, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, p_complaint_id, v_wo_id, p_actor_user_id,
    'reopen', trim(p_reason), p_correlation_id, v_idem
  )
  RETURNING id INTO v_fb_id;

  -- Escalate complaint & work order back to active manager review
  UPDATE public.complaints AS cmp
  SET status = 'escalated',
      version = cmp.version + 1,
      updated_at = now()
  WHERE cmp.organization_id = p_organization_id
    AND cmp.id = p_complaint_id
    AND cmp.version = p_expected_version
  RETURNING * INTO v_complaint;

  IF v_wo_id IS NOT NULL THEN
    UPDATE public.work_orders AS wo
    SET status = 'escalated',
        access_instructions_visible = false,
        version = wo.version + 1,
        updated_at = now()
    WHERE wo.organization_id = p_organization_id AND wo.id = v_wo_id;
  END IF;

  INSERT INTO public.approvals (
    organization_id, complaint_id, work_order_id, approval_type, status,
    requested_by_user_id, request_summary
  ) VALUES (
    p_organization_id, p_complaint_id, v_wo_id, 'manual_escalation', 'pending',
    p_actor_user_id,
    'Case reopened/disputed (' || v_complaint.reference_code || '): ' || left(trim(p_reason), 600)
  )
  RETURNING id INTO v_approval_id;

  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, 'complaint', p_complaint_id, v_from_status, 'escalated',
    p_actor_user_id, v_actor_type,
    'Reopened/disputed: ' || left(trim(p_reason), 400),
    p_correlation_id, 'status:reopen:' || v_idem
  );

  FOR v_mgr IN
    SELECT m.user_id FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.role IN ('owner', 'manager')
      AND m.status = 'active'
  LOOP
    INSERT INTO public.notifications (
      organization_id, recipient_user_id, complaint_id, work_order_id, channel,
      title, body, delivery_status, idempotency_key
    ) VALUES (
      p_organization_id, v_mgr.user_id, p_complaint_id, v_wo_id, 'in_app',
      'Case reopened / disputed (' || v_complaint.reference_code || ')',
      left(trim(p_reason), 400),
      'sent', 'notif:reopen:' || v_idem || ':' || v_mgr.user_id::text
    )
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING;
  END LOOP;

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, v_actor_type, 'complaint.reopened_dispute', 'complaint', p_complaint_id,
    'escalated', p_correlation_id, 'audit:reopen:' || v_idem,
    jsonb_build_object(
      'from_status', v_from_status,
      'feedback_id', v_fb_id,
      'approval_id', v_approval_id,
      'superseded_closures', v_superseded,
      'dispute_attachment_id', v_attachment_id
    )
  );

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'complaint.reopened_dispute', 'complaint', p_complaint_id,
    'outbox:reopen:' || v_idem, p_correlation_id,
    jsonb_build_object(
      'organizationId', p_organization_id,
      'complaintId', p_complaint_id,
      'feedbackId', v_fb_id,
      'approvalId', v_approval_id,
      'supersededClosures', v_superseded
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT
    v_fb_id, v_complaint.id, v_complaint.status, v_complaint.version,
    v_approval_id, v_attachment_id, v_superseded, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Real-Database Manager Operational Report Views (Non-Financial Only!)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_ops_report_org_overview
WITH (security_invoker = true) AS
SELECT
  org.id AS organization_id,
  org.slug AS organization_slug,
  org.name AS organization_name,
  count(c.id)::integer AS total_cases,
  count(c.id) FILTER (WHERE c.status NOT IN ('resolved', 'closed', 'cancelled'))::integer AS open_cases,
  count(c.id) FILTER (WHERE c.status = 'intake')::integer AS intake_cases,
  count(c.id) FILTER (WHERE c.status = 'awaiting_assignment')::integer AS awaiting_assignment_cases,
  count(c.id) FILTER (WHERE c.status IN ('assigned', 'scheduled', 'in_progress'))::integer AS active_field_cases,
  count(c.id) FILTER (WHERE c.status = 'awaiting_verification')::integer AS awaiting_verification_cases,
  count(c.id) FILTER (WHERE c.status = 'escalated')::integer AS escalated_cases,
  count(c.id) FILTER (WHERE c.status IN ('resolved', 'closed'))::integer AS resolved_or_closed_cases,
  count(c.id) FILTER (WHERE c.status = 'closed')::integer AS closed_cases,
  (
    SELECT count(DISTINCT fb.complaint_id)::integer
    FROM public.case_feedback fb
    WHERE fb.organization_id = org.id AND fb.action = 'reopen'
  ) AS reopened_cases_count,
  (
    SELECT COALESCE(round(avg(ccs.resolution_duration_minutes))::integer, 0)
    FROM public.case_closure_summaries ccs
    WHERE ccs.organization_id = org.id AND ccs.superseded_at IS NULL
  ) AS avg_resolution_minutes,
  (
    SELECT COALESCE(
      round(percentile_cont(0.5) WITHIN GROUP (ORDER BY ccs.resolution_duration_minutes))::integer,
      0
    )
    FROM public.case_closure_summaries ccs
    WHERE ccs.organization_id = org.id AND ccs.superseded_at IS NULL
  ) AS median_resolution_minutes,
  (
    SELECT count(*)::integer
    FROM public.case_closure_summaries ccs
    WHERE ccs.organization_id = org.id AND ccs.superseded_at IS NULL AND ccs.sla_met = true
  ) AS sla_met_closures,
  (
    SELECT count(*)::integer
    FROM public.case_closure_summaries ccs
    WHERE ccs.organization_id = org.id AND ccs.superseded_at IS NULL AND ccs.sla_met = false
  ) AS sla_missed_closures,
  (
    SELECT count(*)::integer
    FROM public.approvals a
    WHERE a.organization_id = org.id AND a.status = 'pending'
  ) AS pending_exceptions_count,
  (
    SELECT count(*)::integer
    FROM public.workflow_dead_letters dl
    WHERE dl.organization_id = org.id AND dl.status = 'open'
  ) AS open_dead_letters_count
FROM public.organizations org
LEFT JOIN public.complaints c
  ON c.organization_id = org.id
GROUP BY org.id, org.slug, org.name;

CREATE OR REPLACE VIEW public.v_ops_report_by_category
WITH (security_invoker = true) AS
SELECT
  c.organization_id,
  c.category,
  count(c.id)::integer AS total_cases,
  count(c.id) FILTER (WHERE c.status NOT IN ('resolved', 'closed', 'cancelled'))::integer AS open_cases,
  count(c.id) FILTER (WHERE c.status = 'closed')::integer AS closed_cases,
  count(c.id) FILTER (WHERE c.status = 'escalated')::integer AS escalated_cases,
  COALESCE(round(avg(ccs.resolution_duration_minutes) FILTER (WHERE ccs.superseded_at IS NULL))::integer, 0) AS avg_resolution_minutes,
  count(ccs.id) FILTER (WHERE ccs.superseded_at IS NULL AND ccs.sla_met = true)::integer AS sla_met_count,
  count(ccs.id) FILTER (WHERE ccs.superseded_at IS NULL AND ccs.sla_met = false)::integer AS sla_missed_count
FROM public.complaints c
LEFT JOIN public.case_closure_summaries ccs
  ON ccs.organization_id = c.organization_id
 AND ccs.complaint_id = c.id
 AND ccs.superseded_at IS NULL
GROUP BY c.organization_id, c.category;

REVOKE ALL ON FUNCTION
  public.close_complaint_atomic(uuid, uuid, uuid, integer, text, uuid, text, text),
  public.reopen_or_dispute_case_atomic(uuid, uuid, uuid, integer, text, text, text, integer, text, text, text)
FROM PUBLIC;

GRANT SELECT ON public.v_ops_report_org_overview, public.v_ops_report_by_category TO poppy_authenticated;
GRANT EXECUTE ON FUNCTION
  public.close_complaint_atomic(uuid, uuid, uuid, integer, text, uuid, text, text),
  public.reopen_or_dispute_case_atomic(uuid, uuid, uuid, integer, text, text, text, integer, text, text, text)
TO poppy_authenticated;
