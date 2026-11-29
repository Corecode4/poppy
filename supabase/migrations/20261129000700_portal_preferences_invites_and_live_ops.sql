-- Migration: 20261129000700_portal_preferences_invites_and_live_ops.sql
-- Purpose: Customer portal persistence for notification preferences, organization invites,
--          tenant verification/reopen/feedback records, strict demo-vs-customer account isolation,
--          and security_invoker SLA dashboard view.

-- ---------------------------------------------------------------------------
-- 1. Strict Demo Fixture Isolation from Real Customer Organizations
-- ---------------------------------------------------------------------------
ALTER TABLE public.profiles
  ADD COLUMN IF NOT EXISTS is_demo_account boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.enforce_demo_customer_isolation()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_org_is_demo boolean;
  v_profile_is_demo boolean;
BEGIN
  SELECT o.is_demo INTO v_org_is_demo
  FROM public.organizations o
  WHERE o.id = NEW.organization_id;

  SELECT p.is_demo_account INTO v_profile_is_demo
  FROM public.profiles p
  WHERE p.id = NEW.user_id;

  IF COALESCE(v_profile_is_demo, false) = true AND COALESCE(v_org_is_demo, false) = false THEN
    RAISE EXCEPTION 'Isolation violation: demo fixture accounts cannot hold membership in a customer organization'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_memberships_demo_isolation ON public.memberships;
CREATE TRIGGER trg_memberships_demo_isolation
  BEFORE INSERT OR UPDATE ON public.memberships
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_demo_customer_isolation();

-- ---------------------------------------------------------------------------
-- 2. Notification Preferences (per user per organization)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.notification_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  in_app_enabled boolean NOT NULL DEFAULT true,
  push_enabled boolean NOT NULL DEFAULT false,
  email_enabled boolean NOT NULL DEFAULT false,
  urgent_only boolean NOT NULL DEFAULT false,
  quiet_hours_start text CHECK (quiet_hours_start IS NULL OR quiet_hours_start ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  quiet_hours_end text CHECK (quiet_hours_end IS NULL OR quiet_hours_end ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);

-- ---------------------------------------------------------------------------
-- 3. Organization Invites (Manager Onboarding for Tenants, Contractors & Managers)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.organization_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  email text NOT NULL CHECK (position('@' in email) > 1),
  role text NOT NULL CHECK (role IN ('manager', 'contractor', 'tenant')),
  unit_id uuid,
  company_name text,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
  invited_by_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, unit_id)
    REFERENCES public.units(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_organization_invites_org_status
  ON public.organization_invites (organization_id, status, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Case Verification, Reopen & Tenant Feedback Ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.case_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid NOT NULL,
  work_order_id uuid,
  submitted_by_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  action text NOT NULL CHECK (action IN ('verify_resolution', 'reopen', 'feedback')),
  rating integer CHECK (rating IS NULL OR (rating BETWEEN 1 AND 5)),
  comment text CHECK (comment IS NULL OR length(comment) <= 2000),
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_case_feedback_org_complaint
  ON public.case_feedback (organization_id, complaint_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 5. RLS Policies on New Tables (FORCE ROW LEVEL SECURITY)
-- ---------------------------------------------------------------------------
GRANT SELECT, INSERT, UPDATE ON
  public.notification_preferences,
  public.organization_invites,
  public.case_feedback
TO poppy_authenticated;

ALTER TABLE public.notification_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notification_preferences FORCE ROW LEVEL SECURITY;
ALTER TABLE public.organization_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organization_invites FORCE ROW LEVEL SECURITY;
ALTER TABLE public.case_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.case_feedback FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notification_preferences_select_scoped ON public.notification_preferences;
CREATE POLICY notification_preferences_select_scoped ON public.notification_preferences
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (user_id = public.current_actor_id() AND public.is_org_member(organization_id))
  );

DROP POLICY IF EXISTS notification_preferences_write_self ON public.notification_preferences;
CREATE POLICY notification_preferences_write_self ON public.notification_preferences
  FOR ALL TO poppy_authenticated
  USING (user_id = public.current_actor_id() AND public.is_org_member(organization_id))
  WITH CHECK (user_id = public.current_actor_id() AND public.is_org_member(organization_id));

DROP POLICY IF EXISTS organization_invites_manager_only ON public.organization_invites;
CREATE POLICY organization_invites_manager_only ON public.organization_invites
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS case_feedback_select_scoped ON public.case_feedback;
CREATE POLICY case_feedback_select_scoped ON public.case_feedback
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    OR public.is_assigned_contractor_for_complaint(organization_id, complaint_id)
  );

DROP POLICY IF EXISTS case_feedback_insert_scoped ON public.case_feedback;
CREATE POLICY case_feedback_insert_scoped ON public.case_feedback
  FOR INSERT TO poppy_authenticated
  WITH CHECK (
    submitted_by_user_id = public.current_actor_id()
    AND (
      public.is_org_manager(organization_id)
      OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    )
  );

-- ---------------------------------------------------------------------------
-- 6. Manager SLA & Live Operations Dashboard View (security_invoker = true)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_manager_sla_dashboard
WITH (security_invoker = true) AS
SELECT
  org.id AS organization_id,
  org.slug AS organization_slug,
  org.name AS organization_name,
  org.autonomy_enabled,
  org.is_demo,
  count(c.id) FILTER (WHERE c.status NOT IN ('resolved', 'closed', 'cancelled'))::integer AS open_cases_count,
  count(c.id) FILTER (WHERE c.urgency = 'emergency' AND c.status NOT IN ('resolved', 'closed', 'cancelled'))::integer AS open_emergency_count,
  count(c.id) FILTER (WHERE c.status = 'escalated')::integer AS escalated_cases_count,
  count(c.id) FILTER (
    WHERE c.status NOT IN ('resolved', 'closed', 'cancelled')
      AND c.sla_due_at IS NOT NULL
      AND c.sla_due_at < now()
  )::integer AS sla_breached_count,
  count(c.id) FILTER (
    WHERE c.status NOT IN ('resolved', 'closed', 'cancelled')
      AND c.sla_due_at IS NOT NULL
      AND c.sla_due_at >= now()
      AND c.sla_due_at <= now() + interval '4 hours'
  )::integer AS sla_at_risk_count,
  count(c.id) FILTER (WHERE c.status IN ('resolved', 'closed'))::integer AS resolved_cases_count,
  (
    SELECT count(*)::integer FROM public.approvals a
    WHERE a.organization_id = org.id AND a.status = 'pending'
  ) AS pending_approvals_count,
  (
    SELECT count(*)::integer FROM public.workflow_dead_letters dl
    WHERE dl.organization_id = org.id AND dl.status = 'open'
  ) AS open_dead_letters_count
FROM public.organizations org
LEFT JOIN public.complaints c
  ON c.organization_id = org.id
GROUP BY org.id, org.slug, org.name, org.autonomy_enabled, org.is_demo;

GRANT SELECT ON public.v_manager_sla_dashboard TO poppy_authenticated;
