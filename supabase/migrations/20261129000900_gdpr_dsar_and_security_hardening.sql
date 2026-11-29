-- Migration: 20261129000900_gdpr_dsar_and_security_hardening.sql
-- Purpose: Prompt 09 — GDPR Data Subject Rights (Art. 15 Access/Export & Art. 17 Erasure/Anonymization),
--          privacy request audit ledger, and operational retention purge RPC.

-- ---------------------------------------------------------------------------
-- 1. Privacy / DSAR Requests Table (FORCE RLS)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.privacy_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES public.organizations(id) ON DELETE CASCADE,
  target_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  requested_by_user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
  request_type text NOT NULL
    CHECK (request_type IN ('access_export', 'erasure_anonymization', 'retention_purge')),
  status text NOT NULL DEFAULT 'completed'
    CHECK (status IN ('pending', 'completed', 'rejected')),
  legal_basis_note text NOT NULL,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (NOT (summary ?| ARRAY['password', 'secret', 'api_key', 'reasoning', 'private_reasoning'])),
  correlation_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_privacy_requests_org_created
  ON public.privacy_requests (organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_privacy_requests_org_target
  ON public.privacy_requests (organization_id, target_user_id, created_at DESC);

GRANT SELECT, INSERT ON public.privacy_requests TO poppy_authenticated;
ALTER TABLE public.privacy_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.privacy_requests FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS privacy_requests_select_scoped ON public.privacy_requests;
CREATE POLICY privacy_requests_select_scoped ON public.privacy_requests
  FOR SELECT TO poppy_authenticated
  USING (
    public.is_org_manager(organization_id)
    OR (
      public.is_org_member(organization_id)
      AND (target_user_id = public.current_actor_id() OR requested_by_user_id = public.current_actor_id())
    )
  );

DROP POLICY IF EXISTS privacy_requests_insert_scoped ON public.privacy_requests;
CREATE POLICY privacy_requests_insert_scoped ON public.privacy_requests
  FOR INSERT TO poppy_authenticated
  WITH CHECK (
    public.is_org_manager(organization_id)
    OR (
      public.is_org_member(organization_id)
      AND target_user_id = public.current_actor_id()
      AND requested_by_user_id = public.current_actor_id()
    )
  );

-- ---------------------------------------------------------------------------
-- 2. GDPR Art. 15 Atomic Access / Machine-Readable Export RPC
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.export_user_personal_data_atomic(
  p_organization_id uuid,
  p_target_user_id uuid,
  p_actor_user_id uuid,
  p_correlation_id text DEFAULT 'corr-dsar-export'
)
RETURNS TABLE (
  privacy_request_id uuid,
  exported_at timestamptz,
  payload jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_target_member boolean;
  v_now timestamptz := now();
  v_request_id uuid;
  v_profile jsonb;
  v_membership jsonb;
  v_tenancies jsonb;
  v_complaints jsonb;
  v_messages jsonb;
  v_calls jsonb;
  v_feedback jsonb;
  v_notifications jsonb;
  v_preferences jsonb;
  v_attachments jsonb;
  v_bundle jsonb;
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
    RAISE EXCEPTION 'Forbidden: actor is not an active member of organization'
      USING ERRCODE = '42501';
  END IF;

  IF p_target_user_id <> p_actor_user_id AND v_actor_role NOT IN ('owner', 'manager') THEN
    RAISE EXCEPTION 'Forbidden: only the data subject or an organization manager can export personal data'
      USING ERRCODE = '42501';
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM public.memberships m
    WHERE m.organization_id = p_organization_id AND m.user_id = p_target_user_id
  ) INTO v_target_member;

  IF NOT v_target_member THEN
    RAISE EXCEPTION 'Target user does not hold a membership in organization %', p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT jsonb_build_object(
    'id', p.id,
    'email', p.email,
    'username', p.username,
    'fullName', p.full_name,
    'preferredLanguage', p.preferred_language,
    'allowAiCalls', p.allow_ai_calls,
    'isActive', p.is_active,
    'createdAt', p.created_at,
    'updatedAt', p.updated_at
  )
  INTO v_profile
  FROM public.profiles p
  WHERE p.id = p_target_user_id;

  SELECT jsonb_build_object(
    'membershipId', m.id,
    'organizationId', m.organization_id,
    'role', m.role,
    'status', m.status,
    'createdAt', m.created_at
  )
  INTO v_membership
  FROM public.memberships m
  WHERE m.organization_id = p_organization_id AND m.user_id = p_target_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'tenancyId', t.id,
        'unitId', t.unit_id,
        'status', t.status,
        'startsAt', t.starts_at,
        'endsAt', t.ends_at
      ) ORDER BY t.starts_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_tenancies
  FROM public.tenancies t
  WHERE t.organization_id = p_organization_id AND t.tenant_user_id = p_target_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'complaintId', c.id,
        'referenceCode', c.reference_code,
        'category', c.category,
        'urgency', c.urgency,
        'status', c.status,
        'title', c.title,
        'description', c.description,
        'createdAt', c.created_at,
        'updatedAt', c.updated_at
      ) ORDER BY c.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_complaints
  FROM public.complaints c
  WHERE c.organization_id = p_organization_id AND c.tenant_user_id = p_target_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'messageId', cm.id,
        'conversationId', cm.conversation_id,
        'senderRole', cm.sender_role,
        'body', cm.body,
        'redacted', cm.redacted,
        'createdAt', cm.created_at
      ) ORDER BY cm.created_at ASC
    ),
    '[]'::jsonb
  )
  INTO v_messages
  FROM public.conversation_messages cm
  WHERE cm.organization_id = p_organization_id AND cm.sender_user_id = p_target_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'callSessionId', cs.id,
        'complaintId', cs.complaint_id,
        'calleeType', cs.callee_type,
        'language', cs.language,
        'status', cs.status,
        'recordingOptIn', cs.recording_opt_in,
        'transcriptSummary', cs.transcript_summary,
        'startedAt', cs.started_at,
        'endedAt', cs.ended_at
      ) ORDER BY cs.started_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_calls
  FROM public.call_sessions cs
  WHERE cs.organization_id = p_organization_id
    AND (cs.caller_user_id = p_target_user_id OR cs.callee_user_id = p_target_user_id);

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'feedbackId', fb.id,
        'complaintId', fb.complaint_id,
        'action', fb.action,
        'rating', fb.rating,
        'comment', fb.comment,
        'createdAt', fb.created_at
      ) ORDER BY fb.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_feedback
  FROM public.case_feedback fb
  WHERE fb.organization_id = p_organization_id AND fb.submitted_by_user_id = p_target_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'notificationId', n.id,
        'channel', n.channel,
        'title', n.title,
        'body', n.body,
        'readAt', n.read_at,
        'createdAt', n.created_at
      ) ORDER BY n.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_notifications
  FROM public.notifications n
  WHERE n.organization_id = p_organization_id AND n.recipient_user_id = p_target_user_id;

  SELECT to_jsonb(np.*) INTO v_preferences
  FROM public.notification_preferences np
  WHERE np.organization_id = p_organization_id AND np.user_id = p_target_user_id;

  SELECT COALESCE(
    jsonb_agg(
      jsonb_build_object(
        'attachmentId', a.id,
        'complaintId', a.complaint_id,
        'purpose', a.purpose,
        'mimeType', a.mime_type,
        'byteSize', a.byte_size,
        'createdAt', a.created_at
      ) ORDER BY a.created_at DESC
    ),
    '[]'::jsonb
  )
  INTO v_attachments
  FROM public.attachments a
  WHERE a.organization_id = p_organization_id AND a.uploaded_by = p_target_user_id;

  v_bundle := jsonb_build_object(
    'schemaVersion', 'gdpr-dsar-export.v1',
    'exportedAt', v_now,
    'organizationId', p_organization_id,
    'dataSubjectUserId', p_target_user_id,
    'financeScopeStatus', 'deferred_by_owner',
    'profile', v_profile,
    'membership', v_membership,
    'tenancies', v_tenancies,
    'complaints', v_complaints,
    'messagesAuthored', v_messages,
    'callSessions', v_calls,
    'caseFeedback', v_feedback,
    'notifications', v_notifications,
    'notificationPreferences', COALESCE(v_preferences, '{}'::jsonb),
    'uploadedAttachments', v_attachments
  );

  INSERT INTO public.privacy_requests (
    organization_id, target_user_id, requested_by_user_id, request_type, status,
    legal_basis_note, summary, correlation_id, completed_at
  ) VALUES (
    p_organization_id, p_target_user_id, p_actor_user_id, 'access_export', 'completed',
    'GDPR Art. 15 right of access & Art. 20 machine-readable JSON export',
    jsonb_build_object(
      'complaintsCount', jsonb_array_length(v_complaints),
      'messagesCount', jsonb_array_length(v_messages),
      'callsCount', jsonb_array_length(v_calls),
      'attachmentsCount', jsonb_array_length(v_attachments)
    ),
    p_correlation_id, v_now
  )
  RETURNING id INTO v_request_id;

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, metadata
  ) VALUES (
    p_organization_id,
    p_actor_user_id,
    CASE WHEN v_actor_role IN ('owner', 'manager') THEN 'manager' ELSE v_actor_role END,
    'privacy.dsar_export',
    'privacy_request',
    v_request_id,
    'succeeded',
    p_correlation_id,
    jsonb_build_object('target_user_id', p_target_user_id)
  );

  RETURN QUERY SELECT v_request_id, v_now, v_bundle;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. GDPR Art. 17 Atomic Erasure / Anonymization RPC (Retention-Safe)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.anonymize_user_personal_data_atomic(
  p_organization_id uuid,
  p_target_user_id uuid,
  p_actor_user_id uuid,
  p_reason text DEFAULT 'GDPR Art. 17 erasure request',
  p_correlation_id text DEFAULT 'corr-dsar-erase'
)
RETURNS TABLE (
  privacy_request_id uuid,
  redacted_messages integer,
  redacted_calls integer,
  redacted_feedback integer,
  deleted_notifications integer,
  profile_anonymized boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_actor_role text;
  v_target_email text;
  v_other_active_orgs integer;
  v_redacted_messages integer := 0;
  v_redacted_calls integer := 0;
  v_redacted_feedback integer := 0;
  v_deleted_notifications integer := 0;
  v_profile_anonymized boolean := false;
  v_request_id uuid;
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
    RAISE EXCEPTION 'Forbidden: actor is not an active member of organization'
      USING ERRCODE = '42501';
  END IF;

  IF p_target_user_id <> p_actor_user_id AND v_actor_role NOT IN ('owner', 'manager') THEN
    RAISE EXCEPTION 'Forbidden: only the data subject or an organization manager can request erasure'
      USING ERRCODE = '42501';
  END IF;

  SELECT p.email INTO v_target_email
  FROM public.profiles p
  JOIN public.memberships m ON m.user_id = p.id
  WHERE m.organization_id = p_organization_id AND p.id = p_target_user_id;

  IF v_target_email IS NULL THEN
    RAISE EXCEPTION 'Target user not found in organization %', p_organization_id
      USING ERRCODE = 'P0002';
  END IF;

  -- 1. Redact authored conversation messages in this organization
  UPDATE public.conversation_messages
  SET body = '[erased per GDPR Art. 17]',
      redacted = true
  WHERE organization_id = p_organization_id
    AND sender_user_id = p_target_user_id
    AND redacted = false;
  GET DIAGNOSTICS v_redacted_messages = ROW_COUNT;

  -- 2. Redact call transcripts & clear optional audio storage pointers
  UPDATE public.call_sessions
  SET transcript_summary = NULL,
      audio_storage_path = NULL,
      audio_retention_expires_at = NULL,
      recording_opt_in = false,
      updated_at = now()
  WHERE organization_id = p_organization_id
    AND (caller_user_id = p_target_user_id OR callee_user_id = p_target_user_id)
    AND (transcript_summary IS NOT NULL OR audio_storage_path IS NOT NULL OR recording_opt_in = true);
  GET DIAGNOSTICS v_redacted_calls = ROW_COUNT;

  -- 3. Scrub free-text feedback comments while retaining non-PII verification boolean/action
  UPDATE public.case_feedback
  SET comment = '[erased per GDPR Art. 17]'
  WHERE organization_id = p_organization_id
    AND submitted_by_user_id = p_target_user_id
    AND comment IS NOT NULL
    AND comment <> '[erased per GDPR Art. 17]';
  GET DIAGNOSTICS v_redacted_feedback = ROW_COUNT;

  -- 4. Delete user notifications & preferences in this organization
  DELETE FROM public.notifications
  WHERE organization_id = p_organization_id
    AND recipient_user_id = p_target_user_id;
  GET DIAGNOSTICS v_deleted_notifications = ROW_COUNT;

  DELETE FROM public.notification_preferences
  WHERE organization_id = p_organization_id
    AND user_id = p_target_user_id;

  -- 5. Revoke any pending invites for this email in this organization
  UPDATE public.organization_invites
  SET status = 'revoked'
  WHERE organization_id = p_organization_id
    AND lower(email) = lower(v_target_email)
    AND status = 'pending';

  -- 6. Suspend membership in this organization
  UPDATE public.memberships
  SET status = 'suspended',
      version = version + 1,
      updated_at = now()
  WHERE organization_id = p_organization_id
    AND user_id = p_target_user_id;

  -- 7. Anonymize global profile ONLY if the user holds no active membership in another org
  SELECT count(*)::integer INTO v_other_active_orgs
  FROM public.memberships m
  WHERE m.user_id = p_target_user_id
    AND m.organization_id <> p_organization_id
    AND m.status = 'active';

  IF v_other_active_orgs = 0 THEN
    UPDATE public.profiles
    SET email = 'erased-' || replace(p_target_user_id::text, '-', '') || '@anonymized.invalid',
        username = 'erased_' || substr(replace(p_target_user_id::text, '-', ''), 1, 14),
        full_name = 'Erased User',
        allow_ai_calls = false,
        is_active = false,
        version = version + 1,
        updated_at = now()
    WHERE id = p_target_user_id;
    v_profile_anonymized := true;
  END IF;

  INSERT INTO public.privacy_requests (
    organization_id, target_user_id, requested_by_user_id, request_type, status,
    legal_basis_note, summary, correlation_id, completed_at
  ) VALUES (
    p_organization_id, p_target_user_id, p_actor_user_id, 'erasure_anonymization', 'completed',
    left(trim(COALESCE(NULLIF(p_reason, ''), 'GDPR Art. 17 erasure (statutory audit & maintenance records preserved anonymized under Art. 17(3)(b)/(e))')), 500),
    jsonb_build_object(
      'redactedMessages', v_redacted_messages,
      'redactedCalls', v_redacted_calls,
      'redactedFeedback', v_redacted_feedback,
      'deletedNotifications', v_deleted_notifications,
      'profileAnonymized', v_profile_anonymized
    ),
    p_correlation_id, now()
  )
  RETURNING id INTO v_request_id;

  INSERT INTO public.audit_events (
    organization_id, actor_user_id, actor_type, action, entity_type, entity_id,
    outcome, correlation_id, metadata
  ) VALUES (
    p_organization_id,
    p_actor_user_id,
    CASE WHEN v_actor_role IN ('owner', 'manager') THEN 'manager' ELSE v_actor_role END,
    'privacy.dsar_erasure',
    'privacy_request',
    v_request_id,
    'succeeded',
    p_correlation_id,
    jsonb_build_object(
      'target_user_id', p_target_user_id,
      'profile_anonymized', v_profile_anonymized,
      'redacted_messages', v_redacted_messages,
      'redacted_calls', v_redacted_calls
    )
  );

  RETURN QUERY SELECT
    v_request_id,
    v_redacted_messages,
    v_redacted_calls,
    v_redacted_feedback,
    v_deleted_notifications,
    v_profile_anonymized;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Operational Retention Purge RPC (Messages, Call Media, Expired Invites)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.purge_expired_operational_data()
RETURNS TABLE (
  redacted_messages integer,
  redacted_call_transcripts integer,
  cleared_call_audio integer,
  expired_invites integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_media record;
  v_expired_invites integer := 0;
BEGIN
  SELECT * INTO v_media FROM public.purge_expired_ephemeral_media();

  UPDATE public.organization_invites
  SET status = 'expired'
  WHERE status = 'pending'
    AND expires_at < now();
  GET DIAGNOSTICS v_expired_invites = ROW_COUNT;

  RETURN QUERY SELECT
    COALESCE(v_media.redacted_messages, 0),
    COALESCE(v_media.redacted_call_transcripts, 0),
    COALESCE(v_media.cleared_call_audio, 0),
    v_expired_invites;
END;
$$;

REVOKE ALL ON FUNCTION
  public.export_user_personal_data_atomic(uuid, uuid, uuid, text),
  public.anonymize_user_personal_data_atomic(uuid, uuid, uuid, text, text),
  public.purge_expired_operational_data()
FROM PUBLIC;

GRANT EXECUTE ON FUNCTION
  public.export_user_personal_data_atomic(uuid, uuid, uuid, text),
  public.anonymize_user_personal_data_atomic(uuid, uuid, uuid, text, text),
  public.purge_expired_operational_data()
TO poppy_authenticated;
