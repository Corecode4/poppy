-- Global maintenance is restricted to the database maintenance role.
REVOKE EXECUTE ON FUNCTION public.purge_expired_operational_data(),
  public.purge_expired_ephemeral_media() FROM PUBLIC, poppy_authenticated;

CREATE FUNCTION public.purge_expired_operational_data(p_organization uuid)
RETURNS TABLE (redacted_messages integer, redacted_call_transcripts integer,
               cleared_call_audio integer, expired_invites integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.is_org_manager(p_organization) THEN
    RAISE EXCEPTION 'A manager membership is required' USING ERRCODE = '42501';
  END IF;
  UPDATE public.conversation_messages SET body='[redacted per retention policy]', redacted=true
    WHERE organization_id=p_organization AND NOT redacted AND retention_expires_at<=now();
  GET DIAGNOSTICS redacted_messages = ROW_COUNT;
  UPDATE public.call_sessions SET transcript_summary=NULL, updated_at=now()
    WHERE organization_id=p_organization AND transcript_summary IS NOT NULL AND transcript_retention_expires_at<=now();
  GET DIAGNOSTICS redacted_call_transcripts = ROW_COUNT;
  UPDATE public.call_sessions SET audio_storage_path=NULL, updated_at=now()
    WHERE organization_id=p_organization AND audio_storage_path IS NOT NULL
      AND (audio_retention_expires_at IS NULL OR audio_retention_expires_at<=now());
  GET DIAGNOSTICS cleared_call_audio = ROW_COUNT;
  UPDATE public.organization_invites SET status='expired'
    WHERE organization_id=p_organization AND status='pending' AND expires_at<now();
  GET DIAGNOSTICS expired_invites = ROW_COUNT;
  RETURN NEXT;
END;
$$;
REVOKE ALL ON FUNCTION public.purge_expired_operational_data(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.purge_expired_operational_data(uuid) TO poppy_authenticated;
