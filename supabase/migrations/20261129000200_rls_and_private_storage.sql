-- Migration: 20261129000200_rls_and_private_storage.sql
-- Purpose: Tenant isolation & least privilege via PostgreSQL RLS + private signed storage policies.
-- Security invariant: NEVER trusts user-editable JWT user_metadata; all roles derive from public.memberships.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'poppy_authenticated') THEN
    CREATE ROLE poppy_authenticated NOLOGIN;
  END IF;
  -- On hosted Supabase, grant poppy_authenticated to built-in authenticated role so JWT sessions inherit policies.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'GRANT poppy_authenticated TO authenticated';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 1. Authoritative Server-Derived Identity & Membership Helpers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_actor_id()
RETURNS uuid
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  session_val text;
  jwt_sub text;
BEGIN
  session_val := nullif(current_setting('app.current_user_id', true), '');
  IF session_val IS NOT NULL THEN
    RETURN session_val::uuid;
  END IF;

  -- Supabase PostgREST sets request.jwt.claim.sub from a verified JWT (never user_metadata).
  jwt_sub := nullif(current_setting('request.jwt.claim.sub', true), '');
  IF jwt_sub IS NOT NULL THEN
    RETURN jwt_sub::uuid;
  END IF;

  RETURN NULL;
EXCEPTION WHEN invalid_text_representation THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.is_org_member(p_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships m
    WHERE m.organization_id = p_org_id
      AND m.user_id = public.current_actor_id()
      AND m.status = 'active'
  );
$$;

CREATE OR REPLACE FUNCTION public.has_org_role(p_org_id uuid, p_roles text[])
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.memberships m
    WHERE m.organization_id = p_org_id
      AND m.user_id = public.current_actor_id()
      AND m.status = 'active'
      AND m.role = ANY (p_roles)
  );
$$;

CREATE OR REPLACE FUNCTION public.is_org_manager(p_org_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.has_org_role(p_org_id, ARRAY['owner', 'manager']);
$$;

CREATE OR REPLACE FUNCTION public.is_assigned_contractor_for_complaint(p_org_id uuid, p_complaint_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.work_orders wo
    JOIN public.contractors c
      ON c.organization_id = wo.organization_id
     AND c.id = wo.assigned_contractor_id
    WHERE wo.organization_id = p_org_id
      AND wo.complaint_id = p_complaint_id
      AND c.user_id = public.current_actor_id()
      AND public.has_org_role(p_org_id, ARRAY['contractor'])
  );
$$;

CREATE OR REPLACE FUNCTION public.is_assigned_contractor_for_work_order(p_org_id uuid, p_work_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.work_orders wo
    JOIN public.contractors c
      ON c.organization_id = wo.organization_id
     AND c.id = wo.assigned_contractor_id
    WHERE wo.organization_id = p_org_id
      AND wo.id = p_work_order_id
      AND c.user_id = public.current_actor_id()
      AND public.has_org_role(p_org_id, ARRAY['contractor'])
  );
$$;

CREATE OR REPLACE FUNCTION public.is_tenant_owner_of_complaint(p_org_id uuid, p_complaint_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.complaints cmp
    WHERE cmp.organization_id = p_org_id
      AND cmp.id = p_complaint_id
      AND cmp.tenant_user_id = public.current_actor_id()
      AND public.has_org_role(p_org_id, ARRAY['tenant'])
  );
$$;

-- ---------------------------------------------------------------------------
-- 2. Grants to poppy_authenticated (least privilege)
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO poppy_authenticated;
GRANT SELECT, INSERT, UPDATE ON
  public.organizations,
  public.profiles,
  public.memberships,
  public.properties,
  public.units,
  public.tenancies,
  public.contractors,
  public.contractor_skills,
  public.contractor_availability,
  public.policies,
  public.complaints,
  public.work_orders,
  public.appointments,
  public.attachments,
  public.conversations,
  public.conversation_messages,
  public.call_sessions,
  public.status_events,
  public.agent_runs,
  public.tool_calls,
  public.approvals,
  public.notifications,
  public.transactional_outbox
TO poppy_authenticated;

-- Append-only audit_events: SELECT + INSERT only (never UPDATE/DELETE)
GRANT SELECT, INSERT ON public.audit_events TO poppy_authenticated;

-- ---------------------------------------------------------------------------
-- 3. Enable & FORCE Row Level Security on Every Operational Table
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'organizations', 'profiles', 'memberships', 'properties', 'units', 'tenancies',
    'contractors', 'contractor_skills', 'contractor_availability', 'policies',
    'complaints', 'work_orders', 'appointments', 'attachments',
    'conversations', 'conversation_messages', 'call_sessions', 'status_events',
    'agent_runs', 'tool_calls', 'approvals', 'notifications', 'audit_events',
    'transactional_outbox'
  ] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', tbl);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------
-- 4. Least-Privilege RLS Policies (Tenant, Contractor, Manager; Cross-Org Denied)
-- ---------------------------------------------------------------------------

-- organizations
DROP POLICY IF EXISTS org_select_member ON public.organizations;
CREATE POLICY org_select_member ON public.organizations
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_member(id));

DROP POLICY IF EXISTS org_update_manager ON public.organizations;
CREATE POLICY org_update_manager ON public.organizations
  FOR UPDATE TO poppy_authenticated
  USING (public.is_org_manager(id))
  WITH CHECK (public.is_org_manager(id));

-- profiles (own profile or managers viewing members of their own org)
DROP POLICY IF EXISTS profiles_select_scoped ON public.profiles;
CREATE POLICY profiles_select_scoped ON public.profiles
  FOR SELECT TO poppy_authenticated
  USING (
    id = public.current_actor_id()
    OR EXISTS (
      SELECT 1
      FROM public.memberships target_m
      WHERE target_m.user_id = profiles.id
        AND target_m.status = 'active'
        AND public.is_org_manager(target_m.organization_id)
    )
  );

DROP POLICY IF EXISTS profiles_update_self ON public.profiles;
CREATE POLICY profiles_update_self ON public.profiles
  FOR UPDATE TO poppy_authenticated
  USING (id = public.current_actor_id())
  WITH CHECK (id = public.current_actor_id());

-- memberships (self read, manager manage within own org only)
DROP POLICY IF EXISTS memberships_select_scoped ON public.memberships;
CREATE POLICY memberships_select_scoped ON public.memberships
  FOR SELECT TO poppy_authenticated
  USING (
    user_id = public.current_actor_id()
    OR public.is_org_manager(organization_id)
  );

DROP POLICY IF EXISTS memberships_write_manager ON public.memberships;
CREATE POLICY memberships_write_manager ON public.memberships
  FOR INSERT TO poppy_authenticated
  WITH CHECK (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS memberships_update_manager ON public.memberships;
CREATE POLICY memberships_update_manager ON public.memberships
  FOR UPDATE TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- properties (managers all in org; tenants only properties of their active tenancy; contractors via assigned work orders)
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
        AND public.is_assigned_contractor_for_complaint(cmp.organization_id, cmp.id)
    )
  );

DROP POLICY IF EXISTS properties_write_manager ON public.properties;
CREATE POLICY properties_write_manager ON public.properties
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- units
DROP POLICY IF EXISTS units_select_scoped ON public.units;
CREATE POLICY units_select_scoped ON public.units
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.tenancies t
      WHERE t.organization_id = units.organization_id
        AND t.unit_id = units.id
        AND t.tenant_user_id = public.current_actor_id()
        AND t.status = 'active'
        AND public.has_org_role(units.organization_id, ARRAY['tenant'])
    )
    OR EXISTS (
      SELECT 1 FROM public.complaints cmp
      WHERE cmp.organization_id = units.organization_id
        AND cmp.unit_id = units.id
        AND public.is_assigned_contractor_for_complaint(cmp.organization_id, cmp.id)
    )
  );

DROP POLICY IF EXISTS units_write_manager ON public.units;
CREATE POLICY units_write_manager ON public.units
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- tenancies (managers in org; tenant only own tenancy)
DROP POLICY IF EXISTS tenancies_select_scoped ON public.tenancies;
CREATE POLICY tenancies_select_scoped ON public.tenancies
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (
      tenant_user_id = public.current_actor_id()
      AND public.has_org_role(organization_id, ARRAY['tenant'])
    )
  );

DROP POLICY IF EXISTS tenancies_write_manager ON public.tenancies;
CREATE POLICY tenancies_write_manager ON public.tenancies
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- contractors (managers in org; contractor only self)
DROP POLICY IF EXISTS contractors_select_scoped ON public.contractors;
CREATE POLICY contractors_select_scoped ON public.contractors
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (
      user_id = public.current_actor_id()
      AND public.has_org_role(organization_id, ARRAY['contractor'])
    )
  );

DROP POLICY IF EXISTS contractors_write_manager ON public.contractors;
CREATE POLICY contractors_write_manager ON public.contractors
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- contractor_skills
DROP POLICY IF EXISTS contractor_skills_select_scoped ON public.contractor_skills;
CREATE POLICY contractor_skills_select_scoped ON public.contractor_skills
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.contractors c
      WHERE c.organization_id = contractor_skills.organization_id
        AND c.id = contractor_skills.contractor_id
        AND c.user_id = public.current_actor_id()
    )
  );

DROP POLICY IF EXISTS contractor_skills_write_manager ON public.contractor_skills;
CREATE POLICY contractor_skills_write_manager ON public.contractor_skills
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- contractor_availability (managers + own contractor)
DROP POLICY IF EXISTS contractor_availability_select_scoped ON public.contractor_availability;
CREATE POLICY contractor_availability_select_scoped ON public.contractor_availability
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.contractors c
      WHERE c.organization_id = contractor_availability.organization_id
        AND c.id = contractor_availability.contractor_id
        AND c.user_id = public.current_actor_id()
    )
  );

DROP POLICY IF EXISTS contractor_availability_write_scoped ON public.contractor_availability;
CREATE POLICY contractor_availability_write_scoped ON public.contractor_availability
  FOR ALL TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.contractors c
      WHERE c.organization_id = contractor_availability.organization_id
        AND c.id = contractor_availability.contractor_id
        AND c.user_id = public.current_actor_id()
        AND public.has_org_role(contractor_availability.organization_id, ARRAY['contractor'])
    )
  )
  WITH CHECK (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.contractors c
      WHERE c.organization_id = contractor_availability.organization_id
        AND c.id = contractor_availability.contractor_id
        AND c.user_id = public.current_actor_id()
        AND public.has_org_role(contractor_availability.organization_id, ARRAY['contractor'])
    )
  );

-- policies (managers only; never editable by tenants/contractors)
DROP POLICY IF EXISTS policies_select_manager ON public.policies;
CREATE POLICY policies_select_manager ON public.policies
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS policies_write_manager ON public.policies;
CREATE POLICY policies_write_manager ON public.policies
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- complaints (managers all in org; tenant ONLY own complaints; contractor ONLY complaints with assigned work order)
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
  );

DROP POLICY IF EXISTS complaints_insert_scoped ON public.complaints;
CREATE POLICY complaints_insert_scoped ON public.complaints
  FOR INSERT TO poppy_authenticated
  WITH CHECK (
    public.is_org_manager(organization_id)
    OR (
      tenant_user_id = public.current_actor_id()
      AND public.has_org_role(organization_id, ARRAY['tenant'])
      AND EXISTS (
        SELECT 1 FROM public.tenancies t
        WHERE t.organization_id = complaints.organization_id
          AND t.unit_id = complaints.unit_id
          AND t.tenant_user_id = public.current_actor_id()
          AND t.status = 'active'
      )
    )
  );

DROP POLICY IF EXISTS complaints_update_manager ON public.complaints;
CREATE POLICY complaints_update_manager ON public.complaints
  FOR UPDATE TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- work_orders (managers all in org; tenant read-only for own complaints; assigned contractor read/update own assigned)
DROP POLICY IF EXISTS work_orders_select_scoped ON public.work_orders;
CREATE POLICY work_orders_select_scoped ON public.work_orders
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    OR public.is_assigned_contractor_for_work_order(organization_id, id)
  );

DROP POLICY IF EXISTS work_orders_insert_manager ON public.work_orders;
CREATE POLICY work_orders_insert_manager ON public.work_orders
  FOR INSERT TO poppy_authenticated
  WITH CHECK (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS work_orders_update_scoped ON public.work_orders;
CREATE POLICY work_orders_update_scoped ON public.work_orders
  FOR UPDATE TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_assigned_contractor_for_work_order(organization_id, id)
  )
  WITH CHECK (
    public.is_org_manager(organization_id)
    OR public.is_assigned_contractor_for_work_order(organization_id, id)
  );

-- appointments
DROP POLICY IF EXISTS appointments_select_scoped ON public.appointments;
CREATE POLICY appointments_select_scoped ON public.appointments
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_tenant_owner_of_complaint(organization_id, complaint_id)
    OR public.is_assigned_contractor_for_work_order(organization_id, work_order_id)
  );

DROP POLICY IF EXISTS appointments_write_scoped ON public.appointments;
CREATE POLICY appointments_write_scoped ON public.appointments
  FOR ALL TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR public.is_assigned_contractor_for_work_order(organization_id, work_order_id)
  )
  WITH CHECK (
    public.is_org_manager(organization_id)
    OR public.is_assigned_contractor_for_work_order(organization_id, work_order_id)
  );

-- attachments (private storage records scoped strictly to authorized case participants)
DROP POLICY IF EXISTS attachments_select_scoped ON public.attachments;
CREATE POLICY attachments_select_scoped ON public.attachments
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (complaint_id IS NOT NULL AND public.is_tenant_owner_of_complaint(organization_id, complaint_id))
    OR (work_order_id IS NOT NULL AND public.is_assigned_contractor_for_work_order(organization_id, work_order_id))
    OR (complaint_id IS NOT NULL AND public.is_assigned_contractor_for_complaint(organization_id, complaint_id))
  );

DROP POLICY IF EXISTS attachments_insert_scoped ON public.attachments;
CREATE POLICY attachments_insert_scoped ON public.attachments
  FOR INSERT TO poppy_authenticated
  WITH CHECK (
    uploaded_by = public.current_actor_id()
    AND (
      public.is_org_manager(organization_id)
      OR (complaint_id IS NOT NULL AND public.is_tenant_owner_of_complaint(organization_id, complaint_id))
      OR (work_order_id IS NOT NULL AND public.is_assigned_contractor_for_work_order(organization_id, work_order_id))
    )
  );

-- conversations & conversation_messages
DROP POLICY IF EXISTS conversations_select_scoped ON public.conversations;
CREATE POLICY conversations_select_scoped ON public.conversations
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR participant_user_id = public.current_actor_id()
    OR (complaint_id IS NOT NULL AND public.is_assigned_contractor_for_complaint(organization_id, complaint_id))
  );

DROP POLICY IF EXISTS conversations_insert_scoped ON public.conversations;
CREATE POLICY conversations_insert_scoped ON public.conversations
  FOR INSERT TO poppy_authenticated
  WITH CHECK (
    public.is_org_member(organization_id)
    AND (public.is_org_manager(organization_id) OR participant_user_id = public.current_actor_id())
  );

DROP POLICY IF EXISTS conversation_messages_select_scoped ON public.conversation_messages;
CREATE POLICY conversation_messages_select_scoped ON public.conversation_messages
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR EXISTS (
      SELECT 1 FROM public.conversations cv
      WHERE cv.organization_id = conversation_messages.organization_id
        AND cv.id = conversation_messages.conversation_id
        AND (
          cv.participant_user_id = public.current_actor_id()
          OR (cv.complaint_id IS NOT NULL AND public.is_assigned_contractor_for_complaint(cv.organization_id, cv.complaint_id))
        )
    )
  );

DROP POLICY IF EXISTS conversation_messages_insert_scoped ON public.conversation_messages;
CREATE POLICY conversation_messages_insert_scoped ON public.conversation_messages
  FOR INSERT TO poppy_authenticated
  WITH CHECK (
    public.is_org_member(organization_id)
    AND sender_user_id = public.current_actor_id()
  );

-- call_sessions
DROP POLICY IF EXISTS call_sessions_select_scoped ON public.call_sessions;
CREATE POLICY call_sessions_select_scoped ON public.call_sessions
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR caller_user_id = public.current_actor_id()
    OR callee_user_id = public.current_actor_id()
  );

DROP POLICY IF EXISTS call_sessions_insert_scoped ON public.call_sessions;
CREATE POLICY call_sessions_insert_scoped ON public.call_sessions
  FOR INSERT TO poppy_authenticated
  WITH CHECK (
    public.is_org_member(organization_id)
    AND (public.is_org_manager(organization_id) OR caller_user_id = public.current_actor_id())
  );

-- status_events
DROP POLICY IF EXISTS status_events_select_scoped ON public.status_events;
CREATE POLICY status_events_select_scoped ON public.status_events
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (entity_type = 'complaint' AND public.is_tenant_owner_of_complaint(organization_id, entity_id))
    OR (entity_type = 'complaint' AND public.is_assigned_contractor_for_complaint(organization_id, entity_id))
    OR (entity_type = 'work_order' AND public.is_assigned_contractor_for_work_order(organization_id, entity_id))
  );

-- agent_runs, tool_calls, approvals (manager-scoped operational visibility)
DROP POLICY IF EXISTS agent_runs_select_manager ON public.agent_runs;
CREATE POLICY agent_runs_select_manager ON public.agent_runs
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS tool_calls_select_manager ON public.tool_calls;
CREATE POLICY tool_calls_select_manager ON public.tool_calls
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS approvals_select_manager ON public.approvals;
CREATE POLICY approvals_select_manager ON public.approvals
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS approvals_write_manager ON public.approvals;
CREATE POLICY approvals_write_manager ON public.approvals
  FOR ALL TO poppy_authenticated
  USING (public.is_org_manager(organization_id))
  WITH CHECK (public.is_org_manager(organization_id));

-- notifications (recipient or org manager)
DROP POLICY IF EXISTS notifications_select_scoped ON public.notifications;
CREATE POLICY notifications_select_scoped ON public.notifications
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (recipient_user_id = public.current_actor_id() AND public.is_org_member(organization_id))
  );

DROP POLICY IF EXISTS notifications_update_recipient ON public.notifications;
CREATE POLICY notifications_update_recipient ON public.notifications
  FOR UPDATE TO poppy_authenticated
  USING (recipient_user_id = public.current_actor_id() AND public.is_org_member(organization_id))
  WITH CHECK (recipient_user_id = public.current_actor_id() AND public.is_org_member(organization_id));

-- audit_events (manager read-only; append-only inserts via server/RPC; UPDATE & DELETE denied)
DROP POLICY IF EXISTS audit_events_select_manager ON public.audit_events;
CREATE POLICY audit_events_select_manager ON public.audit_events
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

DROP POLICY IF EXISTS audit_events_insert_manager ON public.audit_events;
CREATE POLICY audit_events_insert_manager ON public.audit_events
  FOR INSERT TO poppy_authenticated
  WITH CHECK (public.is_org_manager(organization_id));

-- transactional_outbox (manager read-only for sync diagnostics; server/RPC manages dispatch)
DROP POLICY IF EXISTS transactional_outbox_select_manager ON public.transactional_outbox;
CREATE POLICY transactional_outbox_select_manager ON public.transactional_outbox
  FOR SELECT TO poppy_authenticated
  USING (public.is_org_manager(organization_id));

-- ---------------------------------------------------------------------------
-- 5. Conditional Supabase Private Storage Bucket & Signed-Access Only Policy
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'storage' AND table_name = 'buckets'
  ) THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    VALUES (
      'poppy-private-evidence',
      'poppy-private-evidence',
      false,
      10485760,
      ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
    )
    ON CONFLICT (id) DO UPDATE
      SET public = false,
          file_size_limit = EXCLUDED.file_size_limit,
          allowed_mime_types = EXCLUDED.allowed_mime_types;
  END IF;
END
$$;
