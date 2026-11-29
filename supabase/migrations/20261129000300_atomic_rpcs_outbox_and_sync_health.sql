-- Migration: 20261129000300_atomic_rpcs_outbox_and_sync_health.sql
-- Purpose: Atomic coupled-write RPCs, idempotency, optimistic concurrency, transactional outbox
--          reconciliation/replay, retention purge, and committed data-sync health views.

-- ---------------------------------------------------------------------------
-- 1. Atomic Coupled Write: Create Complaint + Status Event + Audit + Outbox
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.create_complaint_atomic(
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
  p_title text,
  p_description text,
  p_idempotency_key text,
  p_correlation_id text,
  p_external_reference text DEFAULT NULL
)
RETURNS TABLE (
  complaint_id uuid,
  status text,
  version integer,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_existing public.complaints%ROWTYPE;
  v_existing_outbox uuid;
  v_new_complaint_id uuid;
  v_new_outbox_id uuid;
BEGIN
  IF public.current_actor_id() IS NOT NULL AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch'
      USING ERRCODE = '42501';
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
    RAISE EXCEPTION 'Forbidden: contractors cannot open tenant complaints'
      USING ERRCODE = '42501';
  END IF;

  IF v_actor_role = 'tenant' AND p_tenant_user_id <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: tenant cannot open complaint for another tenant'
      USING ERRCODE = '42501';
  END IF;

  -- Idempotency check: duplicate key returns the existing logical record without creating duplicates.
  SELECT * INTO v_existing
  FROM public.complaints c
  WHERE c.organization_id = p_organization_id
    AND c.idempotency_key = p_idempotency_key;

  IF FOUND THEN
    SELECT o.id INTO v_existing_outbox
    FROM public.transactional_outbox o
    WHERE o.organization_id = p_organization_id
      AND o.idempotency_key = ('complaint.created:' || p_idempotency_key);

    RETURN QUERY SELECT v_existing.id, v_existing.status, v_existing.version, v_existing_outbox, true;
    RETURN;
  END IF;

  -- Ensure tenant actually holds tenancy on this unit when acting as tenant.
  IF v_actor_role = 'tenant' AND NOT EXISTS (
    SELECT 1 FROM public.tenancies t
    WHERE t.organization_id = p_organization_id
      AND t.unit_id = p_unit_id
      AND t.tenant_user_id = p_actor_user_id
      AND t.status = 'active'
  ) THEN
    RAISE EXCEPTION 'Forbidden: tenant has no active tenancy on unit %', p_unit_id
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.complaints (
    organization_id, reference_code, property_id, unit_id, tenancy_id, tenant_user_id,
    channel, language, category, urgency, status, title, description,
    idempotency_key, external_reference
  ) VALUES (
    p_organization_id, p_reference_code, p_property_id, p_unit_id, p_tenancy_id, p_tenant_user_id,
    p_channel, p_language, p_category, p_urgency, 'intake', p_title, p_description,
    p_idempotency_key, p_external_reference
  )
  RETURNING id INTO v_new_complaint_id;

  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key, external_reference
  ) VALUES (
    p_organization_id, 'complaint', v_new_complaint_id, NULL, 'intake',
    p_actor_user_id, CASE WHEN v_actor_role IN ('owner', 'manager') THEN 'manager' ELSE 'tenant' END,
    'Complaint intake recorded', p_correlation_id, 'status:complaint.created:' || p_idempotency_key, p_external_reference
  );

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id,
    CASE WHEN v_actor_role IN ('owner', 'manager') THEN 'manager' ELSE 'tenant' END,
    'complaint.create', 'complaint', v_new_complaint_id,
    'succeeded', p_correlation_id, 'audit:complaint.created:' || p_idempotency_key,
    jsonb_build_object('reference_code', p_reference_code, 'category', p_category, 'urgency', p_urgency)
  );

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'complaint.created', 'complaint', v_new_complaint_id,
    'complaint.created:' || p_idempotency_key, p_correlation_id,
    jsonb_build_object(
      'complaintId', v_new_complaint_id,
      'organizationId', p_organization_id,
      'referenceCode', p_reference_code,
      'category', p_category,
      'urgency', p_urgency,
      'status', 'intake',
      'version', 1
    )
  )
  RETURNING id INTO v_new_outbox_id;

  RETURN QUERY SELECT v_new_complaint_id, 'intake'::text, 1, v_new_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Atomic Coupled Write: Optimistic-Concurrency Complaint Transition
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.transition_complaint_status_atomic(
  p_organization_id uuid,
  p_complaint_id uuid,
  p_actor_user_id uuid,
  p_actor_type text,
  p_expected_version integer,
  p_to_status text,
  p_reason text,
  p_idempotency_key text,
  p_correlation_id text,
  p_external_reference text DEFAULT NULL
)
RETURNS TABLE (
  complaint_id uuid,
  from_status text,
  to_status text,
  version integer,
  outbox_event_id uuid,
  deduplicated boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_existing_event public.status_events%ROWTYPE;
  v_complaint public.complaints%ROWTYPE;
  v_outbox_id uuid;
  v_next_version integer;
BEGIN
  IF public.current_actor_id() IS NOT NULL AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF p_actor_user_id IS NOT NULL THEN
    SELECT m.role INTO v_actor_role
    FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'active';

    IF v_actor_role IS NULL THEN
      RAISE EXCEPTION 'Unauthorized: actor does not belong to organization %', p_organization_id
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- Duplicate idempotency key produces exactly ONE logical change.
  SELECT * INTO v_existing_event
  FROM public.status_events se
  WHERE se.organization_id = p_organization_id
    AND se.idempotency_key = ('status:' || p_idempotency_key);

  IF FOUND THEN
    SELECT * INTO v_complaint
    FROM public.complaints c
    WHERE c.organization_id = p_organization_id AND c.id = p_complaint_id;

    SELECT o.id INTO v_outbox_id
    FROM public.transactional_outbox o
    WHERE o.organization_id = p_organization_id
      AND o.idempotency_key = ('complaint.status_changed:' || p_idempotency_key);

    RETURN QUERY SELECT
      v_complaint.id, v_existing_event.from_status, v_existing_event.to_status,
      v_complaint.version, v_outbox_id, true;
    RETURN;
  END IF;

  SELECT * INTO v_complaint
  FROM public.complaints c
  WHERE c.organization_id = p_organization_id
    AND c.id = p_complaint_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Complaint % not found in organization %', p_complaint_id, p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_complaint.version <> p_expected_version THEN
    RAISE EXCEPTION 'Optimistic concurrency conflict: expected version %, current version %',
      p_expected_version, v_complaint.version
      USING ERRCODE = '40001';
  END IF;

  v_next_version := v_complaint.version + 1;

  UPDATE public.complaints AS c
  SET status = p_to_status,
      version = v_next_version,
      external_reference = COALESCE(p_external_reference, c.external_reference),
      updated_at = now()
  WHERE c.id = p_complaint_id
    AND c.organization_id = p_organization_id
    AND c.version = p_expected_version;

  INSERT INTO public.status_events (
    organization_id, entity_type, entity_id, from_status, to_status,
    actor_user_id, actor_type, reason, correlation_id, idempotency_key, external_reference
  ) VALUES (
    p_organization_id, 'complaint', p_complaint_id, v_complaint.status, p_to_status,
    p_actor_user_id, p_actor_type, p_reason, p_correlation_id, 'status:' || p_idempotency_key, p_external_reference
  );

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, idempotency_key, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, p_actor_type,
    'complaint.status_transition', 'complaint', p_complaint_id,
    'succeeded', p_correlation_id, 'audit:' || p_idempotency_key,
    jsonb_build_object('from_status', v_complaint.status, 'to_status', p_to_status, 'version', v_next_version)
  );

  INSERT INTO public.transactional_outbox (
    organization_id, event_name, aggregate_type, aggregate_id,
    idempotency_key, correlation_id, payload
  ) VALUES (
    p_organization_id, 'complaint.status_changed', 'complaint', p_complaint_id,
    'complaint.status_changed:' || p_idempotency_key, p_correlation_id,
    jsonb_build_object(
      'complaintId', p_complaint_id,
      'organizationId', p_organization_id,
      'fromStatus', v_complaint.status,
      'toStatus', p_to_status,
      'version', v_next_version,
      'externalReference', p_external_reference
    )
  )
  RETURNING id INTO v_outbox_id;

  RETURN QUERY SELECT p_complaint_id, v_complaint.status, p_to_status, v_next_version, v_outbox_id, false;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Transactional Outbox Claim, Publish, Fail & Recovery/Replay Functions
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_outbox_events(
  p_worker_id text,
  p_limit integer DEFAULT 20,
  p_stale_lock_seconds integer DEFAULT 120
)
RETURNS SETOF public.transactional_outbox
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- Reclaim stale processing locks before selecting pending events.
  UPDATE public.transactional_outbox
  SET status = 'pending',
      locked_at = NULL,
      locked_by = NULL,
      updated_at = now()
  WHERE status = 'processing'
    AND locked_at < now() - make_interval(secs => p_stale_lock_seconds);

  RETURN QUERY
  WITH picked AS (
    SELECT o.id
    FROM public.transactional_outbox o
    WHERE o.status = 'pending'
      AND o.available_at <= now()
    ORDER BY o.available_at ASC, o.created_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT GREATEST(1, LEAST(p_limit, 100))
  )
  UPDATE public.transactional_outbox o
  SET status = 'processing',
      attempts = o.attempts + 1,
      locked_at = now(),
      locked_by = p_worker_id,
      version = o.version + 1,
      updated_at = now()
  FROM picked
  WHERE o.id = picked.id
  RETURNING o.*;
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_outbox_published(
  p_event_id uuid,
  p_external_reference text DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_updated integer;
BEGIN
  UPDATE public.transactional_outbox
  SET status = 'published',
      published_at = now(),
      locked_at = NULL,
      locked_by = NULL,
      external_reference = COALESCE(p_external_reference, external_reference),
      last_error = NULL,
      version = version + 1,
      updated_at = now()
  WHERE id = p_event_id
    AND status IN ('pending', 'processing');

  GET DIAGNOSTICS v_updated = ROW_COUNT;
  RETURN v_updated > 0;
END;
$$;

CREATE OR REPLACE FUNCTION public.fail_outbox_event(
  p_event_id uuid,
  p_error text,
  p_backoff_seconds integer DEFAULT 60
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.transactional_outbox%ROWTYPE;
  v_next_status text;
BEGIN
  SELECT * INTO v_row
  FROM public.transactional_outbox
  WHERE id = p_event_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  IF v_row.attempts >= v_row.max_attempts THEN
    v_next_status := 'dead_letter';
  ELSE
    v_next_status := 'pending';
  END IF;

  UPDATE public.transactional_outbox
  SET status = v_next_status,
      available_at = CASE WHEN v_next_status = 'pending' THEN now() + make_interval(secs => GREATEST(5, p_backoff_seconds)) ELSE available_at END,
      locked_at = NULL,
      locked_by = NULL,
      last_error = left(COALESCE(p_error, 'Unknown dispatch failure'), 1000),
      version = version + 1,
      updated_at = now()
  WHERE id = p_event_id;

  RETURN v_next_status;
END;
$$;

CREATE OR REPLACE FUNCTION public.replay_outbox_events(
  p_organization_id uuid,
  p_actor_user_id uuid,
  p_correlation_id text,
  p_include_stale_processing boolean DEFAULT true,
  p_stale_seconds integer DEFAULT 120
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_replayed integer;
BEGIN
  IF public.current_actor_id() IS NOT NULL AND public.current_actor_id() <> p_actor_user_id THEN
    RAISE EXCEPTION 'Forbidden: actor identity mismatch'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.organization_id = p_organization_id
      AND m.user_id = p_actor_user_id
      AND m.status = 'active'
      AND m.role IN ('owner', 'manager')
  ) THEN
    RAISE EXCEPTION 'Forbidden: manager membership required to replay outbox events'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.transactional_outbox
  SET status = 'pending',
      attempts = 0,
      available_at = now(),
      locked_at = NULL,
      locked_by = NULL,
      last_error = NULL,
      version = version + 1,
      updated_at = now()
  WHERE organization_id = p_organization_id
    AND (
      status = 'dead_letter'
      OR (p_include_stale_processing AND status = 'processing' AND locked_at < now() - make_interval(secs => p_stale_seconds))
    );

  GET DIAGNOSTICS v_replayed = ROW_COUNT;

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type,
    outcome, correlation_id, metadata
  ) VALUES (
    p_organization_id, p_actor_user_id, 'manager', 'outbox.replay', 'transactional_outbox',
    'succeeded', p_correlation_id, jsonb_build_object('replayed_count', v_replayed)
  );

  RETURN v_replayed;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Ephemeral Media & Transcript Retention Minimization
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.purge_expired_ephemeral_media()
RETURNS TABLE (
  redacted_messages integer,
  redacted_call_transcripts integer,
  cleared_call_audio integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_msgs integer;
  v_transcripts integer;
  v_audio integer;
BEGIN
  UPDATE public.conversation_messages
  SET body = '[redacted per retention policy]',
      redacted = true
  WHERE NOT redacted
    AND retention_expires_at <= now();
  GET DIAGNOSTICS v_msgs = ROW_COUNT;

  UPDATE public.call_sessions
  SET transcript_summary = NULL,
      updated_at = now()
  WHERE transcript_summary IS NOT NULL
    AND transcript_retention_expires_at <= now();
  GET DIAGNOSTICS v_transcripts = ROW_COUNT;

  UPDATE public.call_sessions
  SET audio_storage_path = NULL,
      updated_at = now()
  WHERE audio_storage_path IS NOT NULL
    AND (audio_retention_expires_at IS NULL OR audio_retention_expires_at <= now());
  GET DIAGNOSTICS v_audio = ROW_COUNT;

  RETURN QUERY SELECT v_msgs, v_transcripts, v_audio;
END;
$$;

-- ---------------------------------------------------------------------------
-- 5. Derived Committed Views: Operational Summary & Data-Sync Health View
-- ---------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_case_operational_summary AS
SELECT
  c.organization_id,
  c.id AS complaint_id,
  c.reference_code,
  c.status,
  c.urgency,
  c.category,
  c.language,
  c.version,
  p.property_code,
  u.unit_code,
  c.tenant_user_id,
  (
    SELECT wo.status
    FROM public.work_orders wo
    WHERE wo.organization_id = c.organization_id AND wo.complaint_id = c.id
    ORDER BY wo.created_at DESC
    LIMIT 1
  ) AS latest_work_order_status,
  (
    SELECT count(*)::integer
    FROM public.transactional_outbox o
    WHERE o.organization_id = c.organization_id
      AND o.aggregate_id = c.id
      AND o.status IN ('pending', 'processing')
  ) AS pending_sync_events,
  c.created_at,
  c.updated_at
FROM public.complaints c
JOIN public.properties p
  ON p.organization_id = c.organization_id AND p.id = c.property_id
JOIN public.units u
  ON u.organization_id = c.organization_id AND u.id = c.unit_id;

CREATE OR REPLACE VIEW public.v_data_sync_health AS
SELECT
  org.id AS organization_id,
  org.slug AS organization_slug,
  count(o.id) FILTER (WHERE o.status = 'pending')::integer AS pending_count,
  count(o.id) FILTER (WHERE o.status = 'processing')::integer AS processing_count,
  count(o.id) FILTER (WHERE o.status = 'published')::integer AS published_count,
  count(o.id) FILTER (WHERE o.status = 'dead_letter')::integer AS dead_letter_count,
  COALESCE(
    EXTRACT(EPOCH FROM (now() - min(o.created_at) FILTER (WHERE o.status IN ('pending', 'processing'))))::integer,
    0
  ) AS oldest_unsynced_age_seconds,
  count(o.id) FILTER (
    WHERE (o.status = 'pending' AND o.available_at < now() - interval '2 minutes')
       OR (o.status = 'processing' AND o.locked_at < now() - interval '2 minutes')
  )::integer AS stale_event_count,
  (
    count(o.id) FILTER (WHERE o.status = 'dead_letter') > 0
    OR count(o.id) FILTER (
      WHERE (o.status = 'pending' AND o.available_at < now() - interval '2 minutes')
         OR (o.status = 'processing' AND o.locked_at < now() - interval '2 minutes')
    ) > 0
  ) AS has_stale_or_failed_alert,
  max(o.published_at) AS last_published_at
FROM public.organizations org
LEFT JOIN public.transactional_outbox o
  ON o.organization_id = org.id
GROUP BY org.id, org.slug;

REVOKE ALL ON FUNCTION
  public.create_complaint_atomic(uuid, uuid, uuid, uuid, uuid, uuid, text, text, text, text, text, text, text, text, text, text),
  public.transition_complaint_status_atomic(uuid, uuid, uuid, text, integer, text, text, text, text, text),
  public.claim_outbox_events(text, integer, integer),
  public.mark_outbox_published(uuid, text),
  public.fail_outbox_event(uuid, text, integer),
  public.replay_outbox_events(uuid, uuid, text, boolean, integer),
  public.purge_expired_ephemeral_media()
FROM PUBLIC;

GRANT SELECT ON public.v_case_operational_summary, public.v_data_sync_health TO poppy_authenticated;
GRANT EXECUTE ON FUNCTION
  public.create_complaint_atomic(uuid, uuid, uuid, uuid, uuid, uuid, text, text, text, text, text, text, text, text, text, text),
  public.transition_complaint_status_atomic(uuid, uuid, uuid, text, integer, text, text, text, text, text),
  public.replay_outbox_events(uuid, uuid, text, boolean, integer)
TO poppy_authenticated;
