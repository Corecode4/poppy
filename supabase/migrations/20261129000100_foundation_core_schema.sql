-- Migration: 20261129000100_foundation_core_schema.sql
-- Purpose: Authoritative multi-organization PostgreSQL schema for Poppy residential maintenance.
-- Scope note: Finance/invoicing/payment tables are intentionally excluded per owner directive (2026-11-29).

-- Uses PostgreSQL core built-in gen_random_uuid() (PG 13+), portable across Supabase and local Postgres.

-- ---------------------------------------------------------------------------
-- 1. Organizations, Profiles & Server-Authoritative Memberships
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.organizations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{2,62}$'),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  default_language text NOT NULL DEFAULT 'de' CHECK (default_language IN ('de', 'en')),
  timezone text NOT NULL DEFAULT 'Europe/Berlin',
  autonomy_enabled boolean NOT NULL DEFAULT false,
  is_demo boolean NOT NULL DEFAULT false,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE CHECK (position('@' in email) > 1),
  username text NOT NULL UNIQUE CHECK (username ~ '^[a-z0-9_]{3,24}$'),
  full_name text NOT NULL CHECK (length(trim(full_name)) BETWEEN 1 AND 160),
  preferred_language text NOT NULL DEFAULT 'de' CHECK (preferred_language IN ('de', 'en')),
  allow_ai_calls boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('owner', 'manager', 'contractor', 'tenant')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('invited', 'active', 'suspended', 'revoked')),
  granted_by uuid REFERENCES public.profiles(id),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id),
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_memberships_user_active
  ON public.memberships (user_id, organization_id, role)
  WHERE status = 'active';

-- ---------------------------------------------------------------------------
-- 2. Properties, Units, Tenancies, Contractors, Skills, Availability & Policies
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.properties (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  property_code text NOT NULL CHECK (property_code ~ '^[A-Z]{2,6}-[0-9]{2,6}$'),
  name text NOT NULL CHECK (length(trim(name)) BETWEEN 1 AND 160),
  street_address text NOT NULL,
  postal_code text NOT NULL,
  city text NOT NULL,
  country_code text NOT NULL DEFAULT 'DE' CHECK (country_code ~ '^[A-Z]{2}$'),
  timezone text NOT NULL DEFAULT 'Europe/Berlin',
  emergency_contact_name text,
  emergency_contact_phone text,
  emergency_instructions_de text,
  emergency_instructions_en text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, property_code),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS public.units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  property_id uuid NOT NULL,
  unit_code text NOT NULL CHECK (length(trim(unit_code)) BETWEEN 1 AND 40),
  floor text,
  access_notes text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, property_id)
    REFERENCES public.properties(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, property_id, unit_code),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS public.tenancies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  unit_id uuid NOT NULL,
  tenant_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('upcoming', 'active', 'ended', 'terminated')),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at IS NULL OR ends_at > starts_at),
  FOREIGN KEY (organization_id, unit_id)
    REFERENCES public.units(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_tenancies_org_tenant
  ON public.tenancies (organization_id, tenant_user_id, status);

CREATE TABLE IF NOT EXISTS public.contractors (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  company_name text NOT NULL CHECK (length(trim(company_name)) BETWEEN 1 AND 160),
  is_approved boolean NOT NULL DEFAULT false,
  service_postal_prefixes text[] NOT NULL DEFAULT '{}',
  insurance_verified_until timestamptz,
  qualification_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS public.contractor_skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  contractor_id uuid NOT NULL,
  trade text NOT NULL CHECK (trade IN ('plumbing', 'heating_hvac', 'electrical', 'locks_security', 'appliances', 'general_maintenance')),
  is_primary boolean NOT NULL DEFAULT false,
  max_preauthorized_cents integer NOT NULL DEFAULT 0 CHECK (max_preauthorized_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, contractor_id)
    REFERENCES public.contractors(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, contractor_id, trade)
);

CREATE TABLE IF NOT EXISTS public.contractor_availability (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  contractor_id uuid NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'available' CHECK (status IN ('available', 'booked', 'unavailable')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (organization_id, contractor_id)
    REFERENCES public.contractors(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_contractor_availability_lookup
  ON public.contractor_availability (organization_id, contractor_id, status, starts_at);

CREATE TABLE IF NOT EXISTS public.policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  policy_version text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  autonomy_mode text NOT NULL DEFAULT 'routine_preauthorized_only'
    CHECK (autonomy_mode IN ('routine_preauthorized_only', 'assist_only', 'disabled')),
  max_preauthorized_spend_cents integer NOT NULL DEFAULT 0 CHECK (max_preauthorized_spend_cents >= 0),
  sla_emergency_minutes integer NOT NULL DEFAULT 15 CHECK (sla_emergency_minutes > 0),
  sla_urgent_minutes integer NOT NULL DEFAULT 120 CHECK (sla_urgent_minutes > 0),
  sla_routine_hours integer NOT NULL DEFAULT 72 CHECK (sla_routine_hours > 0),
  rules jsonb NOT NULL DEFAULT '{}'::jsonb,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, policy_version),
  UNIQUE (organization_id, id)
);

-- ---------------------------------------------------------------------------
-- 3. Complaints, Work Orders, Appointments & Private Attachments
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.complaints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  reference_code text NOT NULL CHECK (reference_code ~ '^P-[A-Z0-9]{6,12}$'),
  property_id uuid NOT NULL,
  unit_id uuid NOT NULL,
  tenancy_id uuid,
  tenant_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  duplicate_of_complaint_id uuid,
  channel text NOT NULL CHECK (channel IN ('web_text', 'in_app_voice', 'android_app', 'manager_console')),
  language text NOT NULL DEFAULT 'de' CHECK (language IN ('de', 'en')),
  category text NOT NULL DEFAULT 'general_maintenance'
    CHECK (category IN ('water_leak', 'heating', 'electrical', 'locks', 'appliances', 'general_maintenance', 'emergency_hazard')),
  urgency text NOT NULL DEFAULT 'routine' CHECK (urgency IN ('emergency', 'urgent', 'routine')),
  status text NOT NULL DEFAULT 'intake'
    CHECK (status IN (
      'intake', 'triaged', 'awaiting_assignment', 'assigned', 'scheduled',
      'in_progress', 'awaiting_verification', 'resolved', 'closed', 'escalated', 'cancelled'
    )),
  title text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  description text NOT NULL CHECK (length(trim(description)) BETWEEN 1 AND 4000),
  onset_description text,
  location_in_unit text,
  access_preferences text,
  autonomy_override boolean,
  sla_due_at timestamptz,
  idempotency_key text NOT NULL,
  external_reference text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, property_id)
    REFERENCES public.properties(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, unit_id)
    REFERENCES public.units(organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, tenancy_id)
    REFERENCES public.tenancies(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, duplicate_of_complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, reference_code),
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_complaints_org_status_updated
  ON public.complaints (organization_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_complaints_org_tenant
  ON public.complaints (organization_id, tenant_user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.work_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid NOT NULL,
  assigned_contractor_id uuid,
  trade text NOT NULL CHECK (trade IN ('plumbing', 'heating_hvac', 'electrical', 'locks_security', 'appliances', 'general_maintenance')),
  status text NOT NULL DEFAULT 'awaiting_assignment'
    CHECK (status IN (
      'awaiting_assignment', 'offered', 'accepted', 'scheduled',
      'in_progress', 'awaiting_verification', 'resolved', 'cancelled', 'escalated'
    )),
  scope_summary text NOT NULL CHECK (length(trim(scope_summary)) BETWEEN 1 AND 2000),
  access_instructions text,
  preauthorized_limit_cents integer NOT NULL DEFAULT 0 CHECK (preauthorized_limit_cents >= 0),
  idempotency_key text NOT NULL,
  external_reference text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, assigned_contractor_id)
    REFERENCES public.contractors(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_work_orders_org_contractor_status
  ON public.work_orders (organization_id, assigned_contractor_id, status);
CREATE INDEX IF NOT EXISTS idx_work_orders_org_complaint
  ON public.work_orders (organization_id, complaint_id);

CREATE TABLE IF NOT EXISTS public.appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid NOT NULL,
  work_order_id uuid NOT NULL,
  contractor_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'proposed'
    CHECK (status IN ('proposed', 'confirmed', 'rescheduled', 'completed', 'no_show', 'cancelled')),
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  tenant_confirmed_at timestamptz,
  contractor_confirmed_at timestamptz,
  idempotency_key text NOT NULL,
  external_reference text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, contractor_id)
    REFERENCES public.contractors(organization_id, id) ON DELETE RESTRICT,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

CREATE INDEX IF NOT EXISTS idx_appointments_contractor_window
  ON public.appointments (organization_id, contractor_id, starts_at, ends_at)
  WHERE status IN ('proposed', 'confirmed', 'rescheduled');

CREATE TABLE IF NOT EXISTS public.attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid,
  work_order_id uuid,
  uploaded_by uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  storage_bucket text NOT NULL DEFAULT 'poppy-private-evidence'
    CHECK (storage_bucket = 'poppy-private-evidence'),
  storage_path text NOT NULL CHECK (storage_path LIKE (organization_id::text || '/%')),
  mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp', 'application/pdf')),
  byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
  sha256_hex text NOT NULL CHECK (sha256_hex ~ '^[a-f0-9]{64}$'),
  purpose text NOT NULL CHECK (purpose IN ('intake_evidence', 'completion_evidence', 'dispute_evidence', 'other')),
  retention_expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (complaint_id IS NOT NULL OR work_order_id IS NOT NULL),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, storage_path),
  UNIQUE (organization_id, id)
);

-- ---------------------------------------------------------------------------
-- 4. Conversations, Minimized-Retention Call Sessions, Status Events
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid,
  participant_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  channel text NOT NULL CHECK (channel IN ('web_text', 'in_app_voice', 'android_app', 'manager_console')),
  language text NOT NULL DEFAULT 'de' CHECK (language IN ('de', 'en')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed', 'archived')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS public.conversation_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL,
  sender_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  sender_role text NOT NULL CHECK (sender_role IN ('tenant', 'manager', 'contractor', 'agent', 'system')),
  body text NOT NULL CHECK (length(body) <= 4000),
  redacted boolean NOT NULL DEFAULT false,
  retention_expires_at timestamptz NOT NULL DEFAULT (now() + interval '90 days'),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, conversation_id)
    REFERENCES public.conversations(organization_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_conversation_messages_conv_created
  ON public.conversation_messages (organization_id, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS public.call_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid,
  work_order_id uuid,
  caller_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  callee_user_id uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  callee_type text NOT NULL CHECK (callee_type IN ('ai_agent', 'platform_user')),
  language text NOT NULL DEFAULT 'de' CHECK (language IN ('de', 'en')),
  status text NOT NULL DEFAULT 'connecting'
    CHECK (status IN ('connecting', 'ringing', 'active', 'completed', 'missed', 'declined', 'failed', 'cancelled')),
  ai_disclosure_shown_at timestamptz,
  recording_opt_in boolean NOT NULL DEFAULT false,
  transcript_summary text,
  transcript_retention_expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  audio_storage_path text,
  audio_retention_expires_at timestamptz,
  gradium_credits_estimated integer NOT NULL DEFAULT 0 CHECK (gradium_credits_estimated >= 0),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (recording_opt_in OR audio_storage_path IS NULL),
  CHECK (audio_storage_path IS NULL OR audio_storage_path LIKE (organization_id::text || '/%')),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS public.status_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  entity_type text NOT NULL CHECK (entity_type IN ('complaint', 'work_order', 'appointment', 'call_session')),
  entity_id uuid NOT NULL,
  from_status text,
  to_status text NOT NULL,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('tenant', 'manager', 'contractor', 'agent', 'workflow', 'system')),
  reason text,
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  external_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_status_events_entity
  ON public.status_events (organization_id, entity_type, entity_id, created_at);

-- ---------------------------------------------------------------------------
-- 5. Agent Runs (No Hidden Reasoning), Tool Calls, Approvals, Notifications
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.agent_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid,
  conversation_id uuid,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  handler text NOT NULL CHECK (handler IN ('communication', 'decision', 'operations', 'monitoring')),
  model_name text NOT NULL,
  policy_version text NOT NULL,
  status text NOT NULL CHECK (status IN ('running', 'completed', 'escalated', 'failed', 'halted')),
  decision_summary jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (decision_summary ?| ARRAY[
      'reasoning', 'chain_of_thought', 'thought', 'thoughts', 'hidden_reasoning', 'private_reasoning'
    ])),
  steps_used integer NOT NULL DEFAULT 0 CHECK (steps_used >= 0),
  tokens_input integer NOT NULL DEFAULT 0 CHECK (tokens_input >= 0),
  tokens_output integer NOT NULL DEFAULT 0 CHECK (tokens_output >= 0),
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE SET NULL,
  FOREIGN KEY (organization_id, conversation_id)
    REFERENCES public.conversations(organization_id, id) ON DELETE SET NULL,
  UNIQUE (organization_id, idempotency_key),
  UNIQUE (organization_id, id)
);

CREATE TABLE IF NOT EXISTS public.tool_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  agent_run_id uuid NOT NULL,
  tool_name text NOT NULL,
  action_intent jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (action_intent ?| ARRAY['reasoning', 'hidden_reasoning', 'private_reasoning'])),
  policy_decision text NOT NULL CHECK (policy_decision IN ('allow', 'deny', 'escalate')),
  policy_reason_code text NOT NULL,
  execution_status text NOT NULL CHECK (execution_status IN ('pending', 'succeeded', 'denied', 'failed')),
  result_summary jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (result_summary ?| ARRAY['reasoning', 'hidden_reasoning', 'private_reasoning'])),
  external_reference text,
  correlation_id text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  FOREIGN KEY (organization_id, agent_run_id)
    REFERENCES public.agent_runs(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS public.approvals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  complaint_id uuid,
  work_order_id uuid,
  approval_type text NOT NULL CHECK (
    approval_type IN ('spend_threshold', 'emergency_override', 'exception_closure', 'vendor_override', 'manual_escalation')
  ),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  requested_by_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_by_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  request_summary text NOT NULL,
  decision_note text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  recipient_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  complaint_id uuid,
  work_order_id uuid,
  channel text NOT NULL CHECK (channel IN ('in_app', 'web_push', 'fcm', 'email')),
  title text NOT NULL,
  body text NOT NULL,
  delivery_status text NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'sent', 'failed', 'read')),
  read_at timestamptz,
  idempotency_key text NOT NULL,
  external_reference text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, complaint_id)
    REFERENCES public.complaints(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, work_order_id)
    REFERENCES public.work_orders(organization_id, id) ON DELETE CASCADE,
  UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread
  ON public.notifications (organization_id, recipient_user_id, created_at DESC)
  WHERE read_at IS NULL;

-- ---------------------------------------------------------------------------
-- 6. Append-Only Audit Events & Transactional Outbox
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  actor_user_id uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  actor_type text NOT NULL CHECK (actor_type IN ('tenant', 'manager', 'contractor', 'agent', 'workflow', 'system')),
  action text NOT NULL,
  entity_type text NOT NULL,
  entity_id uuid,
  outcome text NOT NULL CHECK (outcome IN ('succeeded', 'denied', 'failed', 'escalated')),
  policy_version text,
  correlation_id text NOT NULL,
  idempotency_key text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (metadata ?| ARRAY[
      'reasoning', 'chain_of_thought', 'hidden_reasoning', 'private_reasoning', 'password', 'secret', 'api_key'
    ])),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_audit_events_org_created
  ON public.audit_events (organization_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_events_correlation
  ON public.audit_events (organization_id, correlation_id);

CREATE OR REPLACE FUNCTION public.reject_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'audit_events is append-only and cannot be modified or deleted';
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_events_append_only ON public.audit_events;
CREATE TRIGGER trg_audit_events_append_only
  BEFORE UPDATE OR DELETE ON public.audit_events
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_audit_mutation();

CREATE TABLE IF NOT EXISTS public.transactional_outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  event_name text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id uuid NOT NULL,
  idempotency_key text NOT NULL,
  correlation_id text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'published', 'dead_letter')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts >= 1),
  available_at timestamptz NOT NULL DEFAULT now(),
  locked_at timestamptz,
  locked_by text,
  published_at timestamptz,
  external_reference text,
  last_error text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_outbox_dispatchable
  ON public.transactional_outbox (status, available_at)
  WHERE status IN ('pending', 'processing');
