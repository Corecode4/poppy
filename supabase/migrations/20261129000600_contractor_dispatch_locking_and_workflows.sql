-- Migration: 20261129000600_contractor_dispatch_locking_and_workflows.sql
-- Purpose: Contractor dispatch job offers, durable workflow state & dead-letter tables,
--          version-locked booking concurrency preventing double-booking, least-privilege
--          access instruction visibility, and atomic dispatch/appointment/execution RPCs.

-- ---------------------------------------------------------------------------
-- 1. Extend work_orders & appointments (backward-compatible)
-- ---------------------------------------------------------------------------
ALTER TABLE public.work_orders
  ADD COLUMN IF NOT EXISTS access_instructions_visible boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS completion_summary text,
  ADD COLUMN IF NOT EXISTS completed_at timestamptz,
  ADD COLUMN IF NOT EXISTS no_show_reason text,
  ADD COLUMN IF NOT EXISTS cancelled_reason text,
  ADD COLUMN IF NOT EXISTS workflow_run_id text,
  ADD COLUMN IF NOT EXISTS allowed_notification_channels text[] NOT NULL DEFAULT ARRAY['in_app'];

ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS availability_slot_id uuid,
  ADD COLUMN IF NOT EXISTS reschedule_reason text,
  ADD COLUMN IF NOT EXISTS cancellation_reason text,
  ADD COLUMN IF NOT EXISTS no_show_reported_at timestamptz,
  ADD COLUMN IF NOT EXISTS no_show_reported_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS workflow_run_id text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'fk_appointments_availability_slot'
  ) THEN
    ALTER TABLE public.appointments
      ADD CONSTRAINT fk_appointments_availability_slot
      FOREIGN KEY (organization_id, availability_slot_id)
      REFERENCES public.contractor_availability(organization_id, id)
      ON DELETE SET NULL;
  END IF;
END
$$;

-- Hard database guard preventing two active appointments from double-booking the same verified slot
CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_unique_active_slot
  ON public.appointments (organization_id, availability_slot_id)
  WHERE availability_slot_id IS NOT NULL AND status IN ('proposed', 'confirmed');

-- ---------------------------------------------------------------------------
-- 2. Work Order Offers (explicit offer/accept/decline/expire lifecycle)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.work_order_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  work_order_id uuid NOT NULL,
  complaint_id uuid NOT NULL,
  contractor_id uuid NOT NULL,
  availability_slot_id uuid,
  offer_round integer NOT NULL DEFAULT 1 CHECK (offer_round >= 1),
  status text NOT NULL DEFAULT 'offered'
    CHECK (status IN ('offered', 'accepted', 'declined', 'expired', 'withdrawn', 'superseded')),
  expires_at timestamptz NOT NULL,
  responded_at timestamptz,
  decline_reason text,
  workflow_run_id text,
  idempotency_key text NOT NULL,
  external_reference text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, contractor_id)
    REFERENCES public.contractors(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, availability_slot_id)
    REFERENCES public.contractor_availability(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

-- Hard database guard: at most ONE accepted offer per work order (prevents double assignment under races)
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_order_offers_single_accepted
  ON public.work_order_offers (organization_id, work_order_id)
  WHERE status = 'accepted';

-- Hard database guard: at most ONE active open offer per contractor per work order
CREATE UNIQUE INDEX IF NOT EXISTS idx_work_order_offers_single_open_contractor
  ON public.work_order_offers (organization_id, work_order_id, contractor_id)
  WHERE status = 'offered';

CREATE INDEX IF NOT EXISTS idx_work_order_offers_contractor_status
  ON public.work_order_offers (organization_id, contractor_id, status, expires_at);

-- ---------------------------------------------------------------------------
-- 3. Durable Workflow Runs & Dead-Letter Queue
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.workflow_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  workflow_name text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  complaint_id uuid,
  work_order_id uuid,
  status text NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'waiting', 'completed', 'escalated', 'failed', 'dead_letter')),
  current_step text NOT NULL,
  external_run_id text,
  checkpoint_state jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (checkpoint_state ?| ARRAY[
      'reasoning', 'chain_of_thought', 'thought', 'thoughts', 'hidden_reasoning', 'private_reasoning', 'secret', 'api_key'
    ])),
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 4 CHECK (max_attempts >= 1),
  next_retry_at timestamptz,
  deadline_at timestamptz,
  last_error text,
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_workflow_runs_resumable
  ON public.workflow_runs (status, deadline_at, next_retry_at)
  WHERE status IN ('running', 'waiting');

CREATE TABLE IF NOT EXISTS public.workflow_dead_letters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  workflow_run_id uuid,
  workflow_name text NOT NULL,
  event_name text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  complaint_id uuid,
  work_order_id uuid,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (payload ?| ARRAY['reasoning', 'hidden_reasoning', 'private_reasoning', 'secret', 'api_key'])),
  error_message text NOT NULL,
  attempts integer NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'replayed', 'resolved')),
  approval_id uuid REFERENCES public.approvals(id) ON DELETE SET NULL,
  replayed_by_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  replayed_at timestamptz,
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, workflow_run_id)
    REFERENCES public.workflow_runs(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_workflow_dead_letters_org_open
  ON public.workflow_dead_letters (organization_id, status, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. RLS & Least-Privilege Helper for Offered vs Assigned Contractors
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_offered_contractor_for_work_order(p_org_id uuid, p_work_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.work_order_offers woo
    JOIN public.contractors c
      ON c.organization_id = woo.organization_id
     AND c.id = woo.contractor_id
    WHERE woo.organization_id = p_org_id
      AND woo.work_order_id = p_work_order_id
      AND woo.status IN ('offered', 'accepted')
      AND c.user_id = public.current_actor_id()
      AND public.has_org_role(p_org_id, ARRAY['contractor'])
  );
$$;

CREATE OR REPLACE FUNCTION public.is_offered_contractor_for_complaint(p_org_id uuid, p_complaint_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.work_order_offers woo
    JOIN public.contractors c
      ON c.organization_id = woo.organization_id
     AND c.id = woo.contractor_id
    WHERE woo.organization_id = p_org_id
      AND woo.complaint_id = p_complaint_id
      AND woo.status IN ('offered', 'accepted')
      AND c.user_id = public.current_actor_id()
      AND public.has_org_role(p_org_id, ARRAY['contractor'])
  );
$$;

GRANT SELECT, INSERT, UPDATE ON
  public.work_order_offers,
  public.workflow_runs,
  public.workflow_dead_letters
TO poppy_authenticated;

ALTER TABLE public.work_order_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.work_order_offers FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_dead_letters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.workflow_dead_letters FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS work_order_offers_select_scoped ON public.work_order_offers;
CREATE POLICY work_order_offers_select_scoped ON public.work_order_offers
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    OR EXISTS (
      SELECT 1 FROM public.contractors c
      WHERE c.organization_id = work_order_offers.organization_id
        AND c.id = work_order_offers.contractor_id
        AND c.user_id = public.current_actor_id()
        AND public.has_org_role(work_order_offers.organization_id, ARRAY['contractor'])
    )
  );

DROP POLICY IF EXISTS work_order_offers_write_manager ON public.work_order_offers;
CREATE POLICY work_order_offers_write_manager ON public.work_order_offers
  FOR INSERT TO poppy_authenticated
  WITH CHECK (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS work_order_offers_update_scoped ON public.work_order_offers;
CREATE POLICY work_order_offers_update_scoped ON public.work_order_offers
  FOR UPDATE TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.contractors c
      WHERE c.organization_id = work_order_offers.organization_id
        AND c.id = work_order_offers.contractor_id
        AND c.user_id = public.current_actor_id()
        AND public.has_org_role(work_order_offers.organization_id, ARRAY['contractor'])
    )
  )
  WITH CHECK (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.contractors c
      WHERE c.organization_id = work_order_offers.organization_id
        AND c.id = work_order_offers.contractor_id
        AND c.user_id = public.current_actor_id()
        AND public.has_org_role(work_order_offers.organization_id, ARRAY['contractor'])
    )
  );

-- Allow offered contractors to view minimal work order, complaint, and property context
-- (while public.units & access_notes remain strictly hidden until assigned/scheduled!)
DROP POLICY IF EXISTS work_orders_select_scoped ON public.work_orders;
CREATE POLICY work_orders_select_scoped ON public.work_orders
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    OR public.is_assigned_contractor_for_work_order(organization_id, id)
    OR public.is_offered_contractor_for_work_order(organization_id, id)
  );

DROP POLICY IF EXISTS complaints_select_scoped ON public.complaints;
CREATE POLICY complaints_select_scoped ON public.complaints
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (
      tenant_user_id = public.current_actor_id()
      AND public.has_org_role(organization_id, ARRAY['tenant'])
    )
    OR public.is_assigned_contractor_for_complaint(organization_id, id)
    OR public.is_offered_contractor_for_complaint(organization_id, id)
  );

DROP POLICY IF EXISTS properties_select_scoped ON public.properties;
CREATE POLICY properties_select_scoped ON public.properties
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.units u
      JOIN public.tenancies t
        ON t.organization_id = u.organization_id AND t.unit_id = u.id
      WHERE u.organization_id = properties.organization_id
        AND u.property_id = properties.id
        AND t.tenant_user_id = public.current_actor_id()
        AND t.status = 'active'
        AND public.has_org_role(properties.organization_id, ARRAY['tenant'])
    )
    OR EXISTS (
      SELECT 1 FROM public.complaints cmp
      WHERE cmp.organization_id = properties.organization_id
        AND cmp.property_id = properties.id
        AND (
          public.is_assigned_contractor_for_complaint(cmp.organization_id, cmp.id)
          OR public.is_offered_contractor_for_complaint(cmp.organization_id, cmp.id)
        )
    )
  );

-- workflow_runs & workflow_dead_letters: managers only
DROP POLICY IF EXISTS workflow_runs_select_manager ON public.workflow_runs;
CREATE POLICY workflow_runs_select_manager ON public.workflow_runs
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS workflow_runs_write_manager ON public.workflow_runs;
CREATE POLICY workflow_runs_write_manager ON public.workflow_runs
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS workflow_dead_letters_select_manager ON public.workflow_dead_letters;
CREATE POLICY workflow_dead_letters_select_manager ON public.workflow_dead_letters
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS workflow_dead_letters_write_manager ON public.workflow_dead_letters;
CREATE POLICY workflow_dead_letters_write_manager ON public.workflow_dead_letters
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- ---------------------------------------------------------------------------
-- 5. Atomic RPC: Create Work Order & Send Contractor Job Offer
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_work_order_and_offer_atomic(
  p_organization_id uuid,
  p_complaint_id uuid,
  p_trade text,
  p_scope_summary text,
  p_access_instructions text,
  p_preauthorized_limit_cents integer,
  p_contractor_id uuid,
  p_availability_slot_id uuid,
  p_offer_round integer,
  p_expires_at timestamptz,
  p_workflow_run_id text,
  p_work_order_idempotency_key text,
  p_offer_idempotency_key text,
  p_correlation_id text,
  p_actor_user_id uuid DEFAULT NULL,
  p_actor_type text DEFAULT 'workflow',
  p_allowed_channels text[] DEFAULT ARRAY['in_app'],
  p_external_reference text DEFAULT NULL
)
RETURNS TABLE (
  work_order_id uuid,
  offer_id uuid,
  work_order_status text,
  work_order_version integer,
  offer_status text,
  notification_id uuid,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_offer public.work_order_offers%ROWTYPE;
  v_existing_wo public.work_orders%ROWTYPE;
  v_wo public.work_orders%ROWTYPE;
  v_contractor public.contractors%ROWTYPE;
  v_slot public.contractor_availability%ROWTYPE;
  v_complaint public.complaints%ROWTYPE;
  v_offer_id uuid;
  v_notification_id uuid;
  v_outbox_id uuid;
BEGIN
  IF p_actor_user_id IS NOT NULL
     AND public.current_actor_id() IS NOT NULL
     AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch' USING ERRCODE = '42501';
  END IF;

  -- Idempotency check on offer key
  SELECT * INTO v_existing_offer
  FROM public.work_order_offers woo
  WHERE woo.organization_id = p_organization_id
    AND woo.idempotency_key = p_offer_idempotency_key;

  IF FOUND THEN
    SELECT * INTO v_existing_wo
    FROM public.work_orders wo
    WHERE wo.organization_id = p_organization_id AND wo.id = v_existing_offer.work_order_id;

    SELECT n.id INTO v_notification_id
    FROM public.notifications n
    WHERE n.organization_id = p_organization_id
      AND n.idempotency_key = ('notif:offer:' || p_offer_idempotency_key);

    SELECT o.id INTO v_outbox_id
    FROM public.transactional_outbox o
    WHERE o.organization_id = p_organization_id
      AND o.idempotency_key = ('outbox:offer:' || p_offer_idempotency_key);

    RETURN QUERY SELECT
      v_existing_wo.id, v_existing_offer.id, v_existing_wo.status, v_existing_wo.version,
      v_existing_offer.status, v_notification_id, v_outbox_id, true;
    RETURN;
  END IF;

  -- Verify complaint belongs to organization
  SELECT * INTO v_complaint
  FROM public.complaints cmp
  WHERE cmp.organization_id = p_organization_id AND cmp.id = p_complaint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Complaint % not found in organization %', p_complaint_id, p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  -- Verify contractor is approved & registered in org
  SELECT * INTO v_contractor
  FROM public.contractors c
  WHERE c.organization_id = p_organization_id
    AND c.id = p_contractor_id
    AND c.is_approved = true;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Contractor % is not approved or not registered in organization %', p_contractor_id, p_organization_id
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.user_id = v_contractor.user_id
      AND m.role = 'contractor'
      AND m.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Contractor user does not hold an active contractor membership'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.contractor_skills cs
    WHERE cs.organization_id = p_organization_id
      AND cs.contractor_id = p_contractor_id
      AND cs.trade = p_trade
  ) THEN
    RAISE EXCEPTION 'Contractor does not hold required trade skill %', p_trade
      USING ERRCODE = '22023';
  END IF;

  -- Verify availability slot exists and is available (never invent availability)
  IF p_availability_slot_id IS NULL THEN
    RAISE EXCEPTION 'Verified availability slot is required when issuing a contractor job offer'
      USING ERRCODE = '22023';
  END IF;

  SELECT * INTO v_slot
  FROM public.contractor_availability ca
  WHERE ca.organization_id = p_organization_id
    AND ca.id = p_availability_slot_id
    AND ca.contractor_id = p_contractor_id
    AND ca.status = 'available';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Availability slot % is not available for contractor %', p_availability_slot_id, p_contractor_id
      USING ERRCODE = '40001';
  END IF;

  -- Create or fetch work order idempotently (access instructions hidden until scheduled)
  SELECT * INTO v_wo
  FROM public.work_orders wo
  WHERE wo.organization_id = p_organization_id
    AND wo.idempotency_key = p_work_order_idempotency_key
  FOR UPDATE;

  IF NOT FOUND THEN
    INSERT INTO public.work_orders (
      organization_id, complaint_id, trade, status, scope_summary, access_instructions,
      access_instructions_visible, preauthorized_limit_cents, idempotency_key,
      external_reference, workflow_run_id, allowed_notification_channels
    ) VALUES (
      p_organization_id, p_complaint_id, p_trade, 'offered', p_scope_summary, p_access_instructions,
      false, COALESCE(p_preauthorized_limit_cents, 0), p_work_order_idempotency_key,
      p_external_reference, p_workflow_run_id, COALESCE(p_allowed_channels, ARRAY['in_app'])
    )
    RETURNING * INTO v_wo;
  ELSE
    IF v_wo.status IN ('accepted', 'scheduled', 'in_progress', 'awaiting_verification', 'resolved', 'cancelled') THEN
      RAISE EXCEPTION 'Work order % is already in status % and cannot be offered again', v_wo.id, v_wo.status
        USING ERRCODE = '40001';
    END IF;

    UPDATE public.work_orders AS wo
    SET status = 'offered',
        access_instructions_visible = false,
        workflow_run_id = COALESCE(p_workflow_run_id, wo.workflow_run_id),
        external_reference = COALESCE(p_external_reference, wo.external_reference),
        version = wo.version + 1,
        updated_at = now()
    WHERE wo.organization_id = p_organization_id
      AND wo.id = v_wo.id
    RETURNING * INTO v_wo;
  END IF;

  -- Insert job offer
  INSERT INTO public.work_order_offers (
    organization_id, work_order_id, complaint_id, contractor_id, availability_slot_id,
    offer_round, status, expires_at, workflow_run_id, idempotency_key, external_reference
  ) VALUES (
    p_organization_id, v_wo.id, p_complaint_id, p_contractor_id, p_availability_slot_id,
    p_offer_round, 'offered', p_expires_at, p_workflow_run_id, p_offer_idempotency_key, p_external_reference
  )
  RETURNING id INTO v_offer_id;

  -- Status event
  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key, external_reference
  ) VALUES (
    p_organization_id, 'work_order', v_wo.id,
    CASE WHEN p_offer_round = 1 THEN 'awaiting_assignment' ELSE 'offered' END,
    'offered',
    p_actor_user_id, p_actor_type,
    'In-app job offer sent to approved contractor (round ' || p_offer_round || ')',
    p_correlation_id, 'status:offer:' || p_offer_idempotency_key, p_external_reference
  );

  -- In-app notification to authorized registered contractor (committed atomically)
  INSERT INTO public.notifications (
    organization_id, recipient_user_id, complaint_id, work_order_id, channel,
    title, body, delivery_status, idempotency_key, external_reference
  ) VALUES (
    p_organization_id, v_contractor.user_id, p_complaint_id, v_wo.id, 'in_app',
    'New maintenance job offer (' || v_complaint.reference_code || ')',
    'Trade: ' || p_trade || ' — ' || left(p_scope_summary, 200) || '. Accept or decline before deadline.',
    'sent', 'notif:offer:' || p_offer_idempotency_key, p_external_reference
  )
  RETURNING id INTO v_notification_id;

  -- Append-only audit
  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, p_actor_type, 'work_order.offer_sent', 'work_order', v_wo.id,
    'succeeded', p_correlation_id, 'audit:offer:' || p_offer_idempotency_key,
    jsonb_build_object(
      'offer_id', v_offer_id,
      'contractor_id', p_contractor_id,
      'availability_slot_id', p_availability_slot_id,
      'offer_round', p_offer_round,
      'expires_at', p_expires_at,
      'workflow_run_id', p_workflow_run_id
    )
  );

  -- Transactional outbox event
  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'work_order.offered', 'work_order', v_wo.id,
    'outbox:offer:' || p_offer_idempotency_key, p_correlation_id,
    jsonb_build_object(
      'organizationId', p_organization_id,
      'complaintId', p_complaint_id,
      'workOrderId', v_wo.id,
      'offerId', v_offer_id,
      'contractorId', p_contractor_id,
      'availabilitySlotId', p_availability_slot_id,
      'offerRound', p_offer_round,
      'expiresAt', p_expires_at,
      'workflowRunId', p_workflow_run_id
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT
    v_wo.id, v_offer_id, v_wo.status, v_wo.version, 'offered'::text,
    v_notification_id, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 6. Atomic RPC: Contractor Offer Response (Accept with Slot Lock / Decline / Expire)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.respond_to_work_order_offer_atomic(
  p_organization_id uuid,
  p_offer_id uuid,
  p_actor_user_id uuid,
  p_actor_type text,
  p_decision text,
  p_expected_work_order_version integer,
  p_availability_slot_id uuid DEFAULT NULL,
  p_decline_reason text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_correlation_id text DEFAULT 'corr-dispatch',
  p_external_reference text DEFAULT NULL
)
RETURNS TABLE (
  offer_id uuid,
  work_order_id uuid,
  offer_status text,
  work_order_status text,
  work_order_version integer,
  appointment_id uuid,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_offer public.work_order_offers%ROWTYPE;
  v_wo public.work_orders%ROWTYPE;
  v_contractor public.contractors%ROWTYPE;
  v_slot public.contractor_availability%ROWTYPE;
  v_complaint public.complaints%ROWTYPE;
  v_actor_role text;
  v_effective_slot_id uuid;
  v_appt_id uuid;
  v_outbox_id uuid;
  v_idem text;
  v_existing_outbox public.transactional_outbox%ROWTYPE;
BEGIN
  IF p_decision NOT IN ('accept', 'decline', 'expire') THEN
    RAISE EXCEPTION 'Invalid offer decision: %', p_decision USING ERRCODE = '22023';
  END IF;

  IF p_actor_user_id IS NOT NULL
     AND public.current_actor_id() IS NOT NULL
     AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch' USING ERRCODE = '42501';
  END IF;

  v_idem := COALESCE(p_idempotency_key, 'offer-resp:' || p_offer_id::text || ':' || p_decision);

  -- Idempotency short-circuit
  SELECT * INTO v_existing_outbox
  FROM public.transactional_outbox o
  WHERE o.organization_id = p_organization_id
    AND o.idempotency_key = ('outbox:offer-resp:' || v_idem);

  IF FOUND THEN
    SELECT * INTO v_offer FROM public.work_order_offers woo WHERE woo.organization_id = p_organization_id AND woo.id = p_offer_id;
    SELECT * INTO v_wo FROM public.work_orders wo WHERE wo.organization_id = p_organization_id AND wo.id = v_offer.work_order_id;
    SELECT a.id INTO v_appt_id
    FROM public.appointments a
    WHERE a.organization_id = p_organization_id AND a.work_order_id = v_wo.id
    ORDER BY a.created_at DESC LIMIT 1;
    RETURN QUERY SELECT
      v_offer.id, v_wo.id, v_offer.status, v_wo.status, v_wo.version, v_appt_id, v_existing_outbox.id, true;
    RETURN;
  END IF;

  -- Lock offer and work order in deterministic order to prevent deadlocks & double assignment
  SELECT * INTO v_offer
  FROM public.work_order_offers woo
  WHERE woo.organization_id = p_organization_id
    AND woo.id = p_offer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Offer % not found in organization %', p_offer_id, p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT * INTO v_wo
  FROM public.work_orders wo
  WHERE wo.organization_id = p_organization_id
    AND wo.id = v_offer.work_order_id
  FOR UPDATE;

  SELECT * INTO v_contractor
  FROM public.contractors c
  WHERE c.organization_id = p_organization_id
    AND c.id = v_offer.contractor_id
  FOR UPDATE;

  SELECT * INTO v_complaint
  FROM public.complaints cmp
  WHERE cmp.organization_id = p_organization_id
    AND cmp.id = v_offer.complaint_id
  FOR UPDATE;

  -- Authorize caller when human actor provided
  IF p_actor_user_id IS NOT NULL THEN
    SELECT m.role INTO v_actor_role
    FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'active';

    IF v_actor_role IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: actor does not belong to organization' USING ERRCODE = '42501';
    END IF;

    IF v_actor_role = 'contractor' AND v_contractor.user_id <> p_actor_user_id THEN
      RAISE EXCEPTION 'Forbidden: contractor can only respond to own offers' USING ERRCODE = '42501';
    END IF;

    IF v_actor_role = 'tenant' THEN
      RAISE EXCEPTION 'Forbidden: tenants cannot accept or decline contractor offers' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF v_offer.status <> 'offered' THEN
    RAISE EXCEPTION 'Booking conflict: offer % is already %', v_offer.id, v_offer.status
      USING ERRCODE = '40001';
  END IF;

  IF v_wo.version <> p_expected_work_order_version THEN
    RAISE EXCEPTION 'Optimistic concurrency conflict on work order: expected version %, current version %',
      p_expected_work_order_version, v_wo.version
      USING ERRCODE = '40001';
  END IF;

  IF p_decision = 'accept' THEN
    IF v_wo.assigned_contractor_id IS NOT NULL AND v_wo.assigned_contractor_id <> v_offer.contractor_id THEN
      RAISE EXCEPTION 'Booking conflict: work order % is already assigned to another contractor', v_wo.id
        USING ERRCODE = '40001';
    END IF;

    IF v_offer.expires_at < now() THEN
      RAISE EXCEPTION 'Offer % has expired and cannot be accepted', v_offer.id
        USING ERRCODE = '40001';
    END IF;

    v_effective_slot_id := COALESCE(p_availability_slot_id, v_offer.availability_slot_id);
    IF v_effective_slot_id IS NULL THEN
      RAISE EXCEPTION 'Verified availability slot is required to accept offer'
        USING ERRCODE = '22023';
    END IF;

    -- Lock availability slot row & verify still available + no overlapping contractor appointment
    SELECT * INTO v_slot
    FROM public.contractor_availability ca
    WHERE ca.organization_id = p_organization_id
      AND ca.id = v_effective_slot_id
      AND ca.contractor_id = v_offer.contractor_id
    FOR UPDATE;

    IF NOT FOUND OR v_slot.status <> 'available' THEN
      RAISE EXCEPTION 'Booking conflict: availability slot % is no longer available', v_effective_slot_id
        USING ERRCODE = '40001';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.appointments existing_a
      WHERE existing_a.organization_id = p_organization_id
        AND existing_a.contractor_id = v_offer.contractor_id
        AND existing_a.status IN ('proposed', 'confirmed')
        AND existing_a.starts_at < v_slot.ends_at
        AND existing_a.ends_at > v_slot.starts_at
    ) THEN
      RAISE EXCEPTION 'Booking conflict: contractor already has an overlapping appointment in this time window'
        USING ERRCODE = '40001';
    END IF;

    -- Reserve verified slot (version-locked)
    UPDATE public.contractor_availability AS ca
    SET status = 'booked',
        version = ca.version + 1,
        updated_at = now()
    WHERE ca.organization_id = p_organization_id
      AND ca.id = v_slot.id
      AND ca.version = v_slot.version;

    -- Mark this offer accepted & supersede any other open offers on the work order
    UPDATE public.work_order_offers AS woo
    SET status = 'accepted',
        availability_slot_id = v_slot.id,
        responded_at = now(),
        version = woo.version + 1,
        updated_at = now()
    WHERE woo.organization_id = p_organization_id
      AND woo.id = v_offer.id;

    UPDATE public.work_order_offers AS woo
    SET status = 'superseded',
        version = woo.version + 1,
        updated_at = now()
    WHERE woo.organization_id = p_organization_id
      AND woo.work_order_id = v_wo.id
      AND woo.id <> v_offer.id
      AND woo.status = 'offered';

    -- Assign contractor & move work order to accepted (access instructions still hidden until tenant confirms!)
    UPDATE public.work_orders AS wo
    SET assigned_contractor_id = v_offer.contractor_id,
        status = 'accepted',
        access_instructions_visible = false,
        external_reference = COALESCE(p_external_reference, wo.external_reference),
        version = wo.version + 1,
        updated_at = now()
    WHERE wo.organization_id = p_organization_id
      AND wo.id = v_wo.id
      AND wo.version = p_expected_work_order_version
    RETURNING * INTO v_wo;

    -- Sync complaint status to assigned
    UPDATE public.complaints AS cmp
    SET status = 'assigned',
        version = cmp.version + 1,
        updated_at = now()
    WHERE cmp.organization_id = p_organization_id
      AND cmp.id = v_complaint.id;

    -- Propose appointment awaiting tenant agreement
    INSERT INTO public.appointments (
      organization_id, complaint_id, work_order_id, contractor_id, availability_slot_id,
      status, starts_at, ends_at, contractor_confirmed_at, workflow_run_id,
      idempotency_key, external_reference
    ) VALUES (
      p_organization_id, v_complaint.id, v_wo.id, v_offer.contractor_id, v_slot.id,
      'proposed', v_slot.starts_at, v_slot.ends_at, now(), v_offer.workflow_run_id,
      'appt:offer:' || v_offer.id::text, p_external_reference
    )
    RETURNING id INTO v_appt_id;

    INSERT INTO public.status_events (
      organization_id, entity_type, entity_id, from_status, to_status,
      actor_user_id, actor_type, reason, correlation_id, idempotency_key, external_reference
    ) VALUES (
      p_organization_id, 'work_order', v_wo.id, 'offered', 'accepted',
      p_actor_user_id, p_actor_type, 'Contractor accepted job offer and proposed verified appointment window',
      p_correlation_id, 'status:offer-resp:' || v_idem, p_external_reference
    );

    -- Notify tenant AFTER state writes in same commit to confirm appointment
    INSERT INTO public.notifications (
      organization_id, recipient_user_id, complaint_id, work_order_id, channel,
      title, body, delivery_status, idempotency_key, external_reference
    ) VALUES (
      p_organization_id, v_complaint.tenant_user_id, v_complaint.id, v_wo.id, 'in_app',
      'Appointment proposal ready (' || v_complaint.reference_code || ')',
      v_contractor.company_name || ' accepted your maintenance request and proposed an appointment window. Please confirm or request reschedule.',
      'sent', 'notif:offer-resp:' || v_idem, p_external_reference
    );

    INSERT INTO public.audit_events (
      organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
      outcome, correlation_id, idempotency_key, metadata
    ) VALUES (
      p_organization_id, p_actor_user_id, p_actor_type, 'work_order.offer_accepted', 'work_order', v_wo.id,
      'succeeded', p_correlation_id, 'audit:offer-resp:' || v_idem,
      jsonb_build_object(
        'offer_id', v_offer.id,
        'contractor_id', v_offer.contractor_id,
        'appointment_id', v_appt_id,
        'availability_slot_id', v_slot.id
      )
    );

    INSERT INTO public.transactional_outbox (
      organization_id, event_name, aggregate_type, aggregate_id,
      idempotency_key, correlation_id, payload
    ) VALUES (
      p_organization_id, 'dispatch.offer_responded', 'work_order', v_wo.id,
      'outbox:offer-resp:' || v_idem, p_correlation_id,
      jsonb_build_object(
        'organizationId', p_organization_id,
        'complaintId', v_complaint.id,
        'workOrderId', v_wo.id,
        'offerId', v_offer.id,
        'contractorId', v_offer.contractor_id,
        'decision', 'accepted',
        'appointmentId', v_appt_id,
        'availabilitySlotId', v_slot.id,
        'workflowRunId', v_offer.workflow_run_id
      )
    )
    RETURNING id INTO v_outbox_id;

    RETURN QUERY SELECT
      v_offer.id, v_wo.id, 'accepted'::text, v_wo.status, v_wo.version, v_appt_id, v_outbox_id, false;
    RETURN;
  END IF;

  -- Decline or expire path
  UPDATE public.work_order_offers AS woo
  SET status = CASE WHEN p_decision = 'decline' THEN 'declined' ELSE 'expired' END,
      responded_at = now(),
      decline_reason = COALESCE(p_decline_reason, CASE WHEN p_decision = 'expire' THEN 'Offer response deadline exceeded' ELSE 'Declined by contractor' END),
      version = woo.version + 1,
      updated_at = now()
  WHERE woo.organization_id = p_organization_id
    AND woo.id = v_offer.id;

  UPDATE public.work_orders AS wo
  SET status = 'awaiting_assignment',
      version = wo.version + 1,
      updated_at = now()
  WHERE wo.organization_id = p_organization_id
    AND wo.id = v_wo.id
    AND wo.version = p_expected_work_order_version
  RETURNING * INTO v_wo;

  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key, external_reference
  ) VALUES (
    p_organization_id, 'work_order', v_wo.id, 'offered', 'awaiting_assignment',
    p_actor_user_id, p_actor_type,
    CASE WHEN p_decision = 'decline' THEN 'Contractor declined job offer' ELSE 'Contractor job offer timed out' END,
    p_correlation_id, 'status:offer-resp:' || v_idem, p_external_reference
  );

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, p_actor_type,
    CASE WHEN p_decision = 'decline' THEN 'work_order.offer_declined' ELSE 'work_order.offer_expired' END,
    'work_order', v_wo.id,
    'succeeded', p_correlation_id, 'audit:offer-resp:' || v_idem,
    jsonb_build_object('offer_id', v_offer.id, 'contractor_id', v_offer.contractor_id, 'reason', p_decline_reason)
  );

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'dispatch.offer_responded', 'work_order', v_wo.id,
    'outbox:offer-resp:' || v_idem, p_correlation_id,
    jsonb_build_object(
      'organizationId', p_organization_id,
      'complaintId', v_complaint.id,
      'workOrderId', v_wo.id,
      'offerId', v_offer.id,
      'contractorId', v_offer.contractor_id,
      'decision', CASE WHEN p_decision = 'decline' THEN 'declined' ELSE 'expired' END,
      'workflowRunId', v_offer.workflow_run_id
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT
    v_offer.id, v_wo.id,
    CASE WHEN p_decision = 'decline' THEN 'declined'::text ELSE 'expired'::text END,
    v_wo.status, v_wo.version, NULL::uuid, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 7. Atomic RPC: Confirm, Reschedule, Cancel, or Report No-Show on Appointment
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.manage_appointment_atomic(
  p_organization_id uuid,
  p_appointment_id uuid,
  p_actor_user_id uuid,
  p_actor_type text,
  p_action text,
  p_expected_appointment_version integer,
  p_new_availability_slot_id uuid DEFAULT NULL,
  p_reason text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_correlation_id text DEFAULT 'corr-appt',
  p_external_reference text DEFAULT NULL
)
RETURNS TABLE (
  appointment_id uuid,
  new_appointment_id uuid,
  appointment_status text,
  appointment_version integer,
  work_order_status text,
  complaint_status text,
  escalation_approval_id uuid,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_appt public.appointments%ROWTYPE;
  v_wo public.work_orders%ROWTYPE;
  v_complaint public.complaints%ROWTYPE;
  v_contractor public.contractors%ROWTYPE;
  v_new_slot public.contractor_availability%ROWTYPE;
  v_actor_role text;
  v_idem text;
  v_existing_outbox public.transactional_outbox%ROWTYPE;
  v_new_appt_id uuid;
  v_approval_id uuid;
  v_outbox_id uuid;
BEGIN
  IF p_action NOT IN ('confirm', 'reschedule', 'cancel', 'no_show') THEN
    RAISE EXCEPTION 'Invalid appointment action: %', p_action USING ERRCODE = '22023';
  END IF;

  IF p_actor_user_id IS NOT NULL
     AND public.current_actor_id() IS NOT NULL
     AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch' USING ERRCODE = '42501';
  END IF;

  v_idem := COALESCE(p_idempotency_key, 'appt:' || p_appointment_id::text || ':' || p_action);

  SELECT * INTO v_existing_outbox
  FROM public.transactional_outbox o
  WHERE o.organization_id = p_organization_id
    AND o.idempotency_key = ('outbox:appt:' || v_idem);

  IF FOUND THEN
    SELECT * INTO v_appt FROM public.appointments a WHERE a.organization_id = p_organization_id AND a.id = p_appointment_id;
    SELECT * INTO v_wo FROM public.work_orders wo WHERE wo.organization_id = p_organization_id AND wo.id = v_appt.work_order_id;
    SELECT * INTO v_complaint FROM public.complaints cmp WHERE cmp.organization_id = p_organization_id AND cmp.id = v_appt.complaint_id;
    RETURN QUERY SELECT
      v_appt.id, NULL::uuid, v_appt.status, v_appt.version, v_wo.status, v_complaint.status, NULL::uuid, v_existing_outbox.id, true;
    RETURN;
  END IF;

  -- Lock rows deterministically
  SELECT * INTO v_appt
  FROM public.appointments a
  WHERE a.organization_id = p_organization_id
    AND a.id = p_appointment_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Appointment % not found in organization %', p_appointment_id, p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_appt.version <> p_expected_appointment_version THEN
    RAISE EXCEPTION 'Optimistic concurrency conflict on appointment: expected %, current %',
      p_expected_appointment_version, v_appt.version
      USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_wo
  FROM public.work_orders wo
  WHERE wo.organization_id = p_organization_id AND wo.id = v_appt.work_order_id
  FOR UPDATE;

  SELECT * INTO v_complaint
  FROM public.complaints cmp
  WHERE cmp.organization_id = p_organization_id AND cmp.id = v_appt.complaint_id
  FOR UPDATE;

  SELECT * INTO v_contractor
  FROM public.contractors c
  WHERE c.organization_id = p_organization_id AND c.id = v_appt.contractor_id
  FOR UPDATE;

  IF p_actor_user_id IS NOT NULL THEN
    SELECT m.role INTO v_actor_role
    FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'active';

    IF v_actor_role IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: actor does not belong to organization' USING ERRCODE = '42501';
    END IF;

    IF v_actor_role = 'tenant' AND v_complaint.tenant_user_id <> p_actor_user_id THEN
      RAISE EXCEPTION 'Forbidden: tenant does not own this complaint/appointment' USING ERRCODE = '42501';
    END IF;

    IF v_actor_role = 'contractor' AND v_contractor.user_id <> p_actor_user_id THEN
      RAISE EXCEPTION 'Forbidden: contractor is not assigned to this appointment' USING ERRCODE = '42501';
    END IF;
  END IF;

  IF p_action = 'confirm' THEN
    IF v_appt.status <> 'proposed' THEN
      RAISE EXCEPTION 'Only proposed appointments can be confirmed (current: %)', v_appt.status
        USING ERRCODE = '40001';
    END IF;

    IF v_actor_role = 'contractor' AND v_appt.tenant_confirmed_at IS NULL THEN
      RAISE EXCEPTION 'Forbidden: tenant agreement is required before confirming appointment'
        USING ERRCODE = '42501';
    END IF;

    IF v_appt.contractor_confirmed_at IS NULL AND v_actor_role <> 'contractor' THEN
      RAISE EXCEPTION 'Contractor confirmation is required before finalizing appointment'
        USING ERRCODE = '40001';
    END IF;

    -- Final overlap check under contractor row lock
    IF EXISTS (
      SELECT 1 FROM public.appointments other_a
      WHERE other_a.organization_id = p_organization_id
        AND other_a.contractor_id = v_appt.contractor_id
        AND other_a.id <> v_appt.id
        AND other_a.status IN ('confirmed')
        AND other_a.starts_at < v_appt.ends_at
        AND other_a.ends_at > v_appt.starts_at
    ) THEN
      RAISE EXCEPTION 'Booking conflict: overlapping confirmed appointment exists for contractor'
        USING ERRCODE = '40001';
    END IF;

    UPDATE public.appointments AS a
    SET status = 'confirmed',
        tenant_confirmed_at = COALESCE(a.tenant_confirmed_at, now()),
        contractor_confirmed_at = COALESCE(a.contractor_confirmed_at, now()),
        external_reference = COALESCE(p_external_reference, a.external_reference),
        version = a.version + 1,
        updated_at = now()
    WHERE a.organization_id = p_organization_id AND a.id = v_appt.id
    RETURNING * INTO v_appt;

    -- Least-privilege access instructions become visible ONLY now that appointment is confirmed & scheduled
    UPDATE public.work_orders AS wo
    SET status = 'scheduled',
        access_instructions_visible = true,
        version = wo.version + 1,
        updated_at = now()
    WHERE wo.organization_id = p_organization_id AND wo.id = v_wo.id
    RETURNING * INTO v_wo;

    UPDATE public.complaints AS cmp
    SET status = 'scheduled',
        version = cmp.version + 1,
        updated_at = now()
    WHERE cmp.organization_id = p_organization_id AND cmp.id = v_complaint.id
    RETURNING * INTO v_complaint;

    INSERT INTO public.status_events (
      organization_id, entity_type, entity_id, from_status, to_status,
      actor_user_id, actor_type, reason, correlation_id, idempotency_key, external_reference
    ) VALUES (
      p_organization_id, 'appointment', v_appt.id, 'proposed', 'confirmed',
      p_actor_user_id, p_actor_type, 'Appointment confirmed by tenant and contractor',
      p_correlation_id, 'status:appt:' || v_idem, p_external_reference
    );

    INSERT INTO public.notifications (
      organization_id, recipient_user_id, complaint_id, work_order_id, channel,
      title, body, delivery_status, idempotency_key
    ) VALUES
      (
        p_organization_id, v_contractor.user_id, v_complaint.id, v_wo.id, 'in_app',
        'Appointment confirmed (' || v_complaint.reference_code || ')',
        'Tenant confirmed the appointment window. Least-privilege access instructions are now unlocked.',
        'sent', 'notif:appt:contractor:' || v_idem
      ),
      (
        p_organization_id, v_complaint.tenant_user_id, v_complaint.id, v_wo.id, 'in_app',
        'Appointment confirmed (' || v_complaint.reference_code || ')',
        'Your repair appointment with ' || v_contractor.company_name || ' is confirmed.',
        'sent', 'notif:appt:tenant:' || v_idem
      );

    INSERT INTO public.audit_events (
      organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
      outcome, correlation_id, idempotency_key, metadata
    ) VALUES (
      p_organization_id, p_actor_user_id, p_actor_type, 'appointment.confirmed', 'appointment', v_appt.id,
      'succeeded', p_correlation_id, 'audit:appt:' || v_idem,
      jsonb_build_object('work_order_id', v_wo.id, 'access_instructions_unlocked', true)
    );

    INSERT INTO public.transactional_outbox (
      organization_id, event_name, aggregate_type, aggregate_id,
      idempotency_key, correlation_id, payload
    ) VALUES (
      p_organization_id, 'appointment.tenant_responded', 'appointment', v_appt.id,
      'outbox:appt:' || v_idem, p_correlation_id,
      jsonb_build_object(
        'organizationId', p_organization_id,
        'complaintId', v_complaint.id,
        'workOrderId', v_wo.id,
        'appointmentId', v_appt.id,
        'action', 'confirmed',
        'workflowRunId', v_appt.workflow_run_id
      )
    )
    RETURNING id INTO v_outbox_id;

    RETURN QUERY SELECT
      v_appt.id, NULL::uuid, v_appt.status, v_appt.version, v_wo.status, v_complaint.status, NULL::uuid, v_outbox_id, false;
    RETURN;
  END IF;

  IF p_action = 'reschedule' THEN
    IF p_new_availability_slot_id IS NULL THEN
      RAISE EXCEPTION 'Verified availability slot is required to reschedule an appointment'
        USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_new_slot
    FROM public.contractor_availability ca
    WHERE ca.organization_id = p_organization_id
      AND ca.id = p_new_availability_slot_id
      AND ca.contractor_id = v_appt.contractor_id
    FOR UPDATE;

    IF NOT FOUND OR v_new_slot.status <> 'available' THEN
      RAISE EXCEPTION 'Booking conflict: requested reschedule slot % is not available', p_new_availability_slot_id
        USING ERRCODE = '40001';
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.appointments other_a
      WHERE other_a.organization_id = p_organization_id
        AND other_a.contractor_id = v_appt.contractor_id
        AND other_a.id <> v_appt.id
        AND other_a.status IN ('proposed', 'confirmed')
        AND other_a.starts_at < v_new_slot.ends_at
        AND other_a.ends_at > v_new_slot.starts_at
    ) THEN
      RAISE EXCEPTION 'Booking conflict: contractor already has an overlapping appointment for reschedule slot'
        USING ERRCODE = '40001';
    END IF;

    -- Release old slot and reserve new slot
    IF v_appt.availability_slot_id IS NOT NULL THEN
      UPDATE public.contractor_availability AS ca
      SET status = 'available', version = ca.version + 1, updated_at = now()
      WHERE ca.organization_id = p_organization_id AND ca.id = v_appt.availability_slot_id;
    END IF;

    UPDATE public.contractor_availability AS ca
    SET status = 'booked', version = ca.version + 1, updated_at = now()
    WHERE ca.organization_id = p_organization_id AND ca.id = v_new_slot.id;

    UPDATE public.appointments AS a
    SET status = 'rescheduled',
        reschedule_reason = COALESCE(p_reason, 'Reschedule requested'),
        version = a.version + 1,
        updated_at = now()
    WHERE a.organization_id = p_organization_id AND a.id = v_appt.id
    RETURNING * INTO v_appt;

    INSERT INTO public.appointments (
      organization_id, complaint_id, work_order_id, contractor_id, availability_slot_id,
      status, starts_at, ends_at,
      tenant_confirmed_at, contractor_confirmed_at,
      workflow_run_id, idempotency_key
    ) VALUES (
      p_organization_id, v_complaint.id, v_wo.id, v_appt.contractor_id, v_new_slot.id,
      'proposed', v_new_slot.starts_at, v_new_slot.ends_at,
      CASE WHEN v_actor_role = 'tenant' THEN now() ELSE NULL END,
      CASE WHEN v_actor_role IN ('contractor', 'manager', 'owner') OR p_actor_type = 'workflow' THEN now() ELSE NULL END,
      v_appt.workflow_run_id,
      'appt:resched:' || v_idem
    )
    RETURNING id INTO v_new_appt_id;

    UPDATE public.work_orders AS wo
    SET status = 'accepted',
        access_instructions_visible = false,
        version = wo.version + 1,
        updated_at = now()
    WHERE wo.organization_id = p_organization_id AND wo.id = v_wo.id
    RETURNING * INTO v_wo;

    INSERT INTO public.status_events (
      organization_id, entity_type, entity_id, from_status, to_status,
      actor_user_id, actor_type, reason, correlation_id, idempotency_key
    ) VALUES (
      p_organization_id, 'appointment', v_appt.id, 'proposed', 'rescheduled',
      p_actor_user_id, p_actor_type, COALESCE(p_reason, 'Appointment rescheduled to new verified slot'),
      p_correlation_id, 'status:appt:' || v_idem
    );

    INSERT INTO public.notifications (
      organization_id, recipient_user_id, complaint_id, work_order_id, channel,
      title, body, delivery_status, idempotency_key
    ) VALUES (
      p_organization_id,
      CASE WHEN v_actor_role = 'tenant' THEN v_contractor.user_id ELSE v_complaint.tenant_user_id END,
      v_complaint.id, v_wo.id, 'in_app',
      'Appointment rescheduled (' || v_complaint.reference_code || ')',
      'A new appointment window has been proposed and requires confirmation.',
      'sent', 'notif:appt:resched:' || v_idem
    );

    INSERT INTO public.audit_events (
      organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
      outcome, correlation_id, idempotency_key, metadata
    ) VALUES (
      p_organization_id, p_actor_user_id, p_actor_type, 'appointment.rescheduled', 'appointment', v_appt.id,
      'succeeded', p_correlation_id, 'audit:appt:' || v_idem,
      jsonb_build_object('new_appointment_id', v_new_appt_id, 'new_slot_id', v_new_slot.id, 'reason', p_reason)
    );

    INSERT INTO public.transactional_outbox (
      organization_id, event_name, aggregate_type, aggregate_id,
      idempotency_key, correlation_id, payload
    ) VALUES (
      p_organization_id, 'appointment.tenant_responded', 'appointment', v_appt.id,
      'outbox:appt:' || v_idem, p_correlation_id,
      jsonb_build_object(
        'organizationId', p_organization_id,
        'complaintId', v_complaint.id,
        'workOrderId', v_wo.id,
        'appointmentId', v_appt.id,
        'newAppointmentId', v_new_appt_id,
        'action', 'rescheduled',
        'workflowRunId', v_appt.workflow_run_id
      )
    )
    RETURNING id INTO v_outbox_id;

    RETURN QUERY SELECT
      v_appt.id, v_new_appt_id, v_appt.status, v_appt.version, v_wo.status, v_complaint.status, NULL::uuid, v_outbox_id, false;
    RETURN;
  END IF;

  IF p_action = 'cancel' THEN
    IF v_appt.availability_slot_id IS NOT NULL THEN
      UPDATE public.contractor_availability AS ca
      SET status = 'available', version = ca.version + 1, updated_at = now()
      WHERE ca.organization_id = p_organization_id AND ca.id = v_appt.availability_slot_id;
    END IF;

    UPDATE public.appointments AS a
    SET status = 'cancelled',
        cancellation_reason = COALESCE(p_reason, 'Cancelled'),
        version = a.version + 1,
        updated_at = now()
    WHERE a.organization_id = p_organization_id AND a.id = v_appt.id
    RETURNING * INTO v_appt;

    UPDATE public.work_orders AS wo
    SET status = 'awaiting_assignment',
        assigned_contractor_id = NULL,
        access_instructions_visible = false,
        cancelled_reason = COALESCE(p_reason, 'Appointment cancelled'),
        version = wo.version + 1,
        updated_at = now()
    WHERE wo.organization_id = p_organization_id AND wo.id = v_wo.id
    RETURNING * INTO v_wo;

    UPDATE public.work_order_offers AS woo
    SET status = 'withdrawn', version = woo.version + 1, updated_at = now()
    WHERE woo.organization_id = p_organization_id
      AND woo.work_order_id = v_wo.id
      AND woo.status = 'accepted';

    UPDATE public.complaints AS cmp
    SET status = 'awaiting_assignment',
        version = cmp.version + 1,
        updated_at = now()
    WHERE cmp.organization_id = p_organization_id AND cmp.id = v_complaint.id
    RETURNING * INTO v_complaint;

    INSERT INTO public.status_events (
      organization_id, entity_type, entity_id, from_status, to_status,
      actor_user_id, actor_type, reason, correlation_id, idempotency_key
    ) VALUES (
      p_organization_id, 'appointment', v_appt.id, 'confirmed', 'cancelled',
      p_actor_user_id, p_actor_type, COALESCE(p_reason, 'Appointment cancelled'),
      p_correlation_id, 'status:appt:' || v_idem
    );

    INSERT INTO public.audit_events (
      organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
      outcome, correlation_id, idempotency_key, metadata
    ) VALUES (
      p_organization_id, p_actor_user_id, p_actor_type, 'appointment.cancelled', 'appointment', v_appt.id,
      'succeeded', p_correlation_id, 'audit:appt:' || v_idem,
      jsonb_build_object('reason', p_reason, 'access_instructions_revoked', true)
    );

    INSERT INTO public.transactional_outbox (
      organization_id, event_name, aggregate_type, aggregate_id,
      idempotency_key, correlation_id, payload
    ) VALUES (
      p_organization_id, 'appointment.cancelled', 'appointment', v_appt.id,
      'outbox:appt:' || v_idem, p_correlation_id,
      jsonb_build_object(
        'organizationId', p_organization_id,
        'complaintId', v_complaint.id,
        'workOrderId', v_wo.id,
        'appointmentId', v_appt.id,
        'reason', p_reason
      )
    )
    RETURNING id INTO v_outbox_id;

    RETURN QUERY SELECT
      v_appt.id, NULL::uuid, v_appt.status, v_appt.version, v_wo.status, v_complaint.status, NULL::uuid, v_outbox_id, false;
    RETURN;
  END IF;

  -- no_show path: revoke access instructions, escalate to manager exception queue
  UPDATE public.appointments AS a
  SET status = 'no_show',
      no_show_reported_at = now(),
      no_show_reported_by = p_actor_user_id,
      cancellation_reason = COALESCE(p_reason, 'No-show reported'),
      version = a.version + 1,
      updated_at = now()
  WHERE a.organization_id = p_organization_id AND a.id = v_appt.id
  RETURNING * INTO v_appt;

  UPDATE public.work_orders AS wo
  SET status = 'escalated',
      access_instructions_visible = false,
      no_show_reason = COALESCE(p_reason, 'No-show reported'),
      version = wo.version + 1,
      updated_at = now()
  WHERE wo.organization_id = p_organization_id AND wo.id = v_wo.id
  RETURNING * INTO v_wo;

  UPDATE public.complaints AS cmp
  SET status = 'escalated',
      version = cmp.version + 1,
      updated_at = now()
  WHERE cmp.organization_id = p_organization_id AND cmp.id = v_complaint.id
  RETURNING * INTO v_complaint;

  INSERT INTO public.approvals (
    organization_id, complaint_id, work_order_id, approval_type, status,
    requested_by_user_id, request_summary
  ) VALUES (
    p_organization_id, v_complaint.id, v_wo.id, 'manual_escalation', 'pending',
    p_actor_user_id,
    'Appointment no-show reported (' || v_complaint.reference_code || '): ' || COALESCE(p_reason, 'Follow-up required')
  )
  RETURNING id INTO v_approval_id;

  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, 'appointment', v_appt.id, 'confirmed', 'no_show',
    p_actor_user_id, p_actor_type, COALESCE(p_reason, 'No-show reported'),
    p_correlation_id, 'status:appt:' || v_idem
  );

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, p_actor_type, 'appointment.no_show', 'appointment', v_appt.id,
    'escalated', p_correlation_id, 'audit:appt:' || v_idem,
    jsonb_build_object('approval_id', v_approval_id, 'reason', p_reason)
  );

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'appointment.no_show', 'appointment', v_appt.id,
    'outbox:appt:' || v_idem, p_correlation_id,
    jsonb_build_object(
      'organizationId', p_organization_id,
      'complaintId', v_complaint.id,
      'workOrderId', v_wo.id,
      'appointmentId', v_appt.id,
      'approvalId', v_approval_id
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT
    v_appt.id, NULL::uuid, v_appt.status, v_appt.version, v_wo.status, v_complaint.status, v_approval_id, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 8. Atomic RPC: Work Order Execution (in_progress -> awaiting_verification -> resolved)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.advance_work_order_execution_atomic(
  p_organization_id uuid,
  p_work_order_id uuid,
  p_actor_user_id uuid,
  p_actor_type text,
  p_action text,
  p_expected_work_order_version integer,
  p_summary text DEFAULT NULL,
  p_evidence_storage_path text DEFAULT NULL,
  p_evidence_mime_type text DEFAULT NULL,
  p_evidence_byte_size integer DEFAULT NULL,
  p_evidence_sha256_hex text DEFAULT NULL,
  p_idempotency_key text DEFAULT NULL,
  p_correlation_id text DEFAULT 'corr-wo-exec'
)
RETURNS TABLE (
  work_order_id uuid,
  work_order_status text,
  work_order_version integer,
  complaint_status text,
  attachment_id uuid,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_wo public.work_orders%ROWTYPE;
  v_complaint public.complaints%ROWTYPE;
  v_contractor public.contractors%ROWTYPE;
  v_actor_role text;
  v_idem text;
  v_existing_outbox public.transactional_outbox%ROWTYPE;
  v_attachment_id uuid;
  v_outbox_id uuid;
  v_from_status text;
  v_to_status text;
BEGIN
  IF p_action NOT IN ('start_work', 'submit_completion', 'mark_resolved') THEN
    RAISE EXCEPTION 'Invalid work order execution action: %', p_action USING ERRCODE = '22023';
  END IF;

  IF p_actor_user_id IS NOT NULL
     AND public.current_actor_id() IS NOT NULL
     AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch' USING ERRCODE = '42501';
  END IF;

  v_idem := COALESCE(p_idempotency_key, 'wo-exec:' || p_work_order_id::text || ':' || p_action);

  SELECT * INTO v_existing_outbox
  FROM public.transactional_outbox o
  WHERE o.organization_id = p_organization_id
    AND o.idempotency_key = ('outbox:wo-exec:' || v_idem);

  IF FOUND THEN
    SELECT * INTO v_wo FROM public.work_orders wo WHERE wo.organization_id = p_organization_id AND wo.id = p_work_order_id;
    SELECT * INTO v_complaint FROM public.complaints cmp WHERE cmp.organization_id = p_organization_id AND cmp.id = v_wo.complaint_id;
    RETURN QUERY SELECT v_wo.id, v_wo.status, v_wo.version, v_complaint.status, NULL::uuid, v_existing_outbox.id, true;
    RETURN;
  END IF;

  SELECT * INTO v_wo
  FROM public.work_orders wo
  WHERE wo.organization_id = p_organization_id AND wo.id = p_work_order_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Work order % not found', p_work_order_id USING ERRCODE = 'P0002';
  END IF;

  IF v_wo.version <> p_expected_work_order_version THEN
    RAISE EXCEPTION 'Optimistic concurrency conflict: expected %, current %',
      p_expected_work_order_version, v_wo.version USING ERRCODE = '40001';
  END IF;

  SELECT * INTO v_complaint
  FROM public.complaints cmp
  WHERE cmp.organization_id = p_organization_id AND cmp.id = v_wo.complaint_id
  FOR UPDATE;

  IF v_wo.assigned_contractor_id IS NOT NULL THEN
    SELECT * INTO v_contractor
    FROM public.contractors c
    WHERE c.organization_id = p_organization_id AND c.id = v_wo.assigned_contractor_id;
  END IF;

  IF p_actor_user_id IS NOT NULL THEN
    SELECT m.role INTO v_actor_role
    FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'active';

    IF v_actor_role IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: actor does not belong to organization' USING ERRCODE = '42501';
    END IF;

    IF p_action IN ('start_work', 'submit_completion')
       AND v_actor_role = 'contractor'
       AND (v_contractor.user_id IS NULL OR v_contractor.user_id <> p_actor_user_id) THEN
      RAISE EXCEPTION 'Forbidden: only assigned contractor or manager can update work progress' USING ERRCODE = '42501';
    END IF;

    IF p_action IN ('start_work', 'submit_completion') AND v_actor_role = 'tenant' THEN
      RAISE EXCEPTION 'Forbidden: tenants cannot mark contractor work started or completed' USING ERRCODE = '42501';
    END IF;

    IF p_action = 'mark_resolved' AND v_actor_role = 'contractor' THEN
      RAISE EXCEPTION 'Forbidden: contractors cannot self-verify or resolve their own work order' USING ERRCODE = '42501';
    END IF;

    IF p_action = 'mark_resolved' AND v_actor_role = 'tenant' AND v_complaint.tenant_user_id <> p_actor_user_id THEN
      RAISE EXCEPTION 'Forbidden: only the complaint tenant or manager can verify resolution' USING ERRCODE = '42501';
    END IF;
  END IF;

  v_from_status := v_wo.status;

  IF p_action = 'start_work' THEN
    IF v_wo.status <> 'scheduled' THEN
      RAISE EXCEPTION 'Work order must be scheduled before starting work (current: %)', v_wo.status USING ERRCODE = '40001';
    END IF;
    v_to_status := 'in_progress';
  ELSIF p_action = 'submit_completion' THEN
    IF v_wo.status NOT IN ('scheduled', 'in_progress') THEN
      RAISE EXCEPTION 'Work order must be scheduled or in_progress to submit completion (current: %)', v_wo.status USING ERRCODE = '40001';
    END IF;
    IF p_summary IS NULL OR length(trim(p_summary)) < 5 THEN
      RAISE EXCEPTION 'Completion evidence summary is required' USING ERRCODE = '22023';
    END IF;
    v_to_status := 'awaiting_verification';

    IF p_evidence_storage_path IS NOT NULL THEN
      INSERT INTO public.attachments (
        organization_id, complaint_id, work_order_id, uploaded_by,
        storage_bucket, storage_path, mime_type, byte_size, sha256_hex, purpose
      ) VALUES (
        p_organization_id, v_complaint.id, v_wo.id, p_actor_user_id,
        'poppy-private-evidence', p_evidence_storage_path, p_evidence_mime_type,
        p_evidence_byte_size, p_evidence_sha256_hex, 'completion_evidence'
      )
      RETURNING id INTO v_attachment_id;
    END IF;

    UPDATE public.appointments AS a
    SET status = 'completed', version = a.version + 1, updated_at = now()
    WHERE a.organization_id = p_organization_id
      AND a.work_order_id = v_wo.id
      AND a.status = 'confirmed';
  ELSE
    -- mark_resolved
    IF v_wo.status <> 'awaiting_verification' THEN
      RAISE EXCEPTION 'Work order must be awaiting_verification with contractor completion before resolution (current: %)', v_wo.status
        USING ERRCODE = '40001';
    END IF;
    v_to_status := 'resolved';
  END IF;

  UPDATE public.work_orders AS wo
  SET status = v_to_status,
      access_instructions_visible = CASE WHEN v_to_status = 'in_progress' THEN wo.access_instructions_visible ELSE false END,
      completion_summary = CASE WHEN p_action = 'submit_completion' THEN p_summary ELSE wo.completion_summary END,
      completed_at = CASE WHEN p_action = 'submit_completion' THEN now() ELSE wo.completed_at END,
      version = wo.version + 1,
      updated_at = now()
  WHERE wo.organization_id = p_organization_id AND wo.id = v_wo.id
  RETURNING * INTO v_wo;

  UPDATE public.complaints AS cmp
  SET status = v_to_status,
      version = cmp.version + 1,
      updated_at = now()
  WHERE cmp.organization_id = p_organization_id AND cmp.id = v_complaint.id
  RETURNING * INTO v_complaint;

  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key
  ) VALUES (
    p_organization_id, 'work_order', v_wo.id, v_from_status, v_to_status,
    p_actor_user_id, p_actor_type, COALESCE(p_summary, 'Work order progressed to ' || v_to_status),
    p_correlation_id, 'status:wo-exec:' || v_idem
  );

  INSERT INTO public.notifications (
    organization_id, recipient_user_id, complaint_id, work_order_id, channel,
    title, body, delivery_status, idempotency_key
  ) VALUES (
    p_organization_id, v_complaint.tenant_user_id, v_complaint.id, v_wo.id, 'in_app',
    'Maintenance status update (' || v_complaint.reference_code || ')',
    CASE
      WHEN v_to_status = 'in_progress' THEN 'Your contractor has started work on the maintenance issue.'
      WHEN v_to_status = 'awaiting_verification' THEN 'Contractor submitted completion evidence. Please verify that the repair is complete.'
      ELSE 'Maintenance repair has been verified and marked resolved.'
    END,
    'sent', 'notif:wo-exec:' || v_idem
  );

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, p_actor_type, 'work_order.' || p_action, 'work_order', v_wo.id,
    'succeeded', p_correlation_id, 'audit:wo-exec:' || v_idem,
    jsonb_build_object('from_status', v_from_status, 'to_status', v_to_status, 'attachment_id', v_attachment_id)
  );

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'work_order.' || v_to_status, 'work_order', v_wo.id,
    'outbox:wo-exec:' || v_idem, p_correlation_id,
    jsonb_build_object(
      'organizationId', p_organization_id,
      'complaintId', v_complaint.id,
      'workOrderId', v_wo.id,
      'status', v_to_status,
      'attachmentId', v_attachment_id
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT v_wo.id, v_wo.status, v_wo.version, v_complaint.status, v_attachment_id, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Atomic RPC: Escalate Dispatch Failure / Exhausted Retries to Manager Exception Queue
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.escalate_dispatch_exception_atomic(
  p_organization_id uuid,
  p_complaint_id uuid,
  p_work_order_id uuid,
  p_workflow_run_id uuid,
  p_approval_type text,
  p_reason text,
  p_event_name text,
  p_attempts integer,
  p_idempotency_key text,
  p_correlation_id text,
  p_record_dead_letter boolean DEFAULT false
)
RETURNS TABLE (
  approval_id uuid,
  dead_letter_id uuid,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing_outbox public.transactional_outbox%ROWTYPE;
  v_approval_id uuid;
  v_dead_letter_id uuid;
  v_outbox_id uuid;
  v_mgr record;
BEGIN
  SELECT * INTO v_existing_outbox
  FROM public.transactional_outbox o
  WHERE o.organization_id = p_organization_id
    AND o.idempotency_key = ('outbox:esc:' || p_idempotency_key);

  IF FOUND THEN
    SELECT a.id INTO v_approval_id
    FROM public.approvals a
    WHERE a.organization_id = p_organization_id
      AND a.complaint_id = p_complaint_id
    ORDER BY a.created_at DESC LIMIT 1;

    SELECT dl.id INTO v_dead_letter_id
    FROM public.workflow_dead_letters dl
    WHERE dl.organization_id = p_organization_id
      AND dl.idempotency_key = ('dl:' || p_idempotency_key);

    RETURN QUERY SELECT v_approval_id, v_dead_letter_id, v_existing_outbox.id, true;
    RETURN;
  END IF;

  IF p_work_order_id IS NOT NULL THEN
    UPDATE public.work_orders AS wo
    SET status = 'escalated',
        access_instructions_visible = false,
        version = wo.version + 1,
        updated_at = now()
    WHERE wo.organization_id = p_organization_id AND wo.id = p_work_order_id;
  END IF;

  UPDATE public.complaints AS cmp
  SET status = 'escalated',
      version = cmp.version + 1,
      updated_at = now()
  WHERE cmp.organization_id = p_organization_id AND cmp.id = p_complaint_id;

  IF p_workflow_run_id IS NOT NULL THEN
    UPDATE public.workflow_runs AS wr
    SET status = CASE WHEN p_record_dead_letter THEN 'dead_letter' ELSE 'escalated' END,
        last_error = left(p_reason, 1000),
        completed_at = now(),
        version = wr.version + 1,
        updated_at = now()
    WHERE wr.organization_id = p_organization_id AND wr.id = p_workflow_run_id;
  END IF;

  INSERT INTO public.approvals (
    organization_id, complaint_id, work_order_id, approval_type, status, request_summary
  ) VALUES (
    p_organization_id, p_complaint_id, p_work_order_id,
    CASE WHEN p_approval_type IN ('spend_threshold', 'emergency_override', 'exception_closure', 'vendor_override', 'manual_escalation')
         THEN p_approval_type ELSE 'manual_escalation' END,
    'pending', left(p_reason, 1000)
  )
  RETURNING id INTO v_approval_id;

  IF p_record_dead_letter THEN
    INSERT INTO public.workflow_dead_letters (
      organization_id, workflow_run_id, workflow_name, event_name,
      aggregate_type, aggregate_id, complaint_id, work_order_id,
      payload, error_message, attempts, status, approval_id,
      correlation_id, idempotency_key
    ) VALUES (
      p_organization_id, p_workflow_run_id, 'poppy-contractor-dispatch-workflow',
      COALESCE(p_event_name, 'complaint.ready_for_dispatch'),
      'complaint', p_complaint_id, p_complaint_id, p_work_order_id,
      jsonb_build_object('complaintId', p_complaint_id, 'workOrderId', p_work_order_id),
      left(p_reason, 1000), GREATEST(1, COALESCE(p_attempts, 1)), 'open', v_approval_id,
      p_correlation_id, 'dl:' || p_idempotency_key
    )
    RETURNING id INTO v_dead_letter_id;
  END IF;

  -- Notify all active org managers in the same committed transaction
  FOR v_mgr IN
    SELECT m.user_id
    FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.role IN ('owner', 'manager')
      AND m.status = 'active'
  LOOP
    INSERT INTO public.notifications (
      organization_id, recipient_user_id, complaint_id, work_order_id, channel,
      title, body, delivery_status, idempotency_key
    ) VALUES (
      p_organization_id, v_mgr.user_id, p_complaint_id, p_work_order_id, 'in_app',
      'Dispatch escalation requires manager action',
      left(p_reason, 500),
      'sent', 'notif:esc:' || p_idempotency_key || ':' || v_mgr.user_id::text
    )
    ON CONFLICT (organization_id, idempotency_key) DO NOTHING;
  END LOOP;

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, NULL, 'workflow', 'dispatch.escalated', 'complaint', p_complaint_id,
    'escalated', p_correlation_id, 'audit:esc:' || p_idempotency_key,
    jsonb_build_object(
      'work_order_id', p_work_order_id,
      'approval_id', v_approval_id,
      'dead_letter_id', v_dead_letter_id,
      'reason', left(p_reason, 500)
    )
  );

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'dispatch.escalated', 'complaint', p_complaint_id,
    'outbox:esc:' || p_idempotency_key, p_correlation_id,
    jsonb_build_object(
      'organizationId', p_organization_id,
      'complaintId', p_complaint_id,
      'workOrderId', p_work_order_id,
      'approvalId', v_approval_id,
      'deadLetterId', v_dead_letter_id
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT v_approval_id, v_dead_letter_id, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Least-Privilege Views (security_invoker = true)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_contractor_work_orders
WITH (security_invoker = true) AS
SELECT
  wo.organization_id,
  wo.id AS work_order_id,
  wo.complaint_id,
  cmp.reference_code,
  cmp.title AS complaint_title,
  cmp.urgency,
  cmp.language,
  wo.trade,
  wo.status AS work_order_status,
  wo.scope_summary,
  wo.assigned_contractor_id,
  wo.preauthorized_limit_cents,
  wo.version AS work_order_version,
  p.name AS property_name,
  p.postal_code,
  p.city,
  u.unit_code,
  -- Strict least-privilege visibility: access instructions only visible once confirmed scheduled / in_progress!
  CASE
    WHEN wo.access_instructions_visible
     AND wo.status IN ('scheduled', 'in_progress')
     AND wo.assigned_contractor_id IS NOT NULL
    THEN wo.access_instructions
    ELSE NULL
  END AS visible_access_instructions,
  wo.access_instructions_visible,
  wo.completion_summary,
  wo.completed_at,
  wo.created_at,
  wo.updated_at
FROM public.work_orders wo
JOIN public.complaints cmp
  ON cmp.organization_id = wo.organization_id AND cmp.id = wo.complaint_id
JOIN public.properties p
  ON p.organization_id = cmp.organization_id AND p.id = cmp.property_id
LEFT JOIN public.units u
  ON u.organization_id = cmp.organization_id AND u.id = cmp.unit_id;

CREATE OR REPLACE VIEW public.v_manager_exception_queue
WITH (security_invoker = true) AS
SELECT
  a.organization_id,
  a.id AS approval_id,
  a.approval_type,
  a.status AS approval_status,
  a.request_summary,
  a.complaint_id,
  cmp.reference_code,
  cmp.status AS complaint_status,
  cmp.urgency,
  a.work_order_id,
  wo.status AS work_order_status,
  dl.id AS dead_letter_id,
  dl.status AS dead_letter_status,
  dl.error_message AS dead_letter_error,
  dl.attempts AS dead_letter_attempts,
  a.created_at
FROM public.approvals a
LEFT JOIN public.complaints cmp
  ON cmp.organization_id = a.organization_id AND cmp.id = a.complaint_id
LEFT JOIN public.work_orders wo
  ON wo.organization_id = a.organization_id AND wo.id = a.work_order_id
LEFT JOIN public.workflow_dead_letters dl
  ON dl.organization_id = a.organization_id AND dl.approval_id = a.id
WHERE a.status = 'pending'
   OR (dl.id IS NOT NULL AND dl.status = 'open');

REVOKE ALL ON FUNCTION
  public.create_work_order_and_offer_atomic(uuid, uuid, text, text, text, integer, uuid, uuid, integer, timestamptz, text, text, text, text, uuid, text, text[], text),
  public.respond_to_work_order_offer_atomic(uuid, uuid, uuid, text, text, integer, uuid, text, text, text, text),
  public.manage_appointment_atomic(uuid, uuid, uuid, text, text, integer, uuid, text, text, text, text),
  public.advance_work_order_execution_atomic(uuid, uuid, uuid, text, text, integer, text, text, text, integer, text, text, text),
  public.escalate_dispatch_exception_atomic(uuid, uuid, uuid, uuid, text, text, text, integer, text, text, boolean)
FROM PUBLIC;

GRANT SELECT ON public.v_contractor_work_orders, public.v_manager_exception_queue TO poppy_authenticated;
GRANT EXECUTE ON FUNCTION
  public.create_work_order_and_offer_atomic(uuid, uuid, text, text, text, integer, uuid, uuid, integer, timestamptz, text, text, text, text, uuid, text, text[], text),
  public.respond_to_work_order_offer_atomic(uuid, uuid, uuid, text, text, integer, uuid, text, text, text, text),
  public.manage_appointment_atomic(uuid, uuid, uuid, text, text, integer, uuid, text, text, text, text),
  public.advance_work_order_execution_atomic(uuid, uuid, uuid, text, text, integer, text, text, text, integer, text, text, text)
TO poppy_authenticated;
