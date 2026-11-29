import { createHmac, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { AttachmentRow, PostgresExecutor } from './types.ts';

export const PRIVATE_STORAGE_BUCKET = 'poppy-private-evidence';
export const MAX_SIGNED_URL_TTL_SECONDS = 900;
export const DEFAULT_SIGNED_URL_TTL_SECONDS = 300;

const ALLOWED_MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf'
};

export function buildOrgScopedStoragePath(params: {
  readonly organizationId: string;
  readonly entityId: string;
  readonly mimeType: string;
  readonly objectId?: string;
}): string {
  const ext = ALLOWED_MIME_EXTENSIONS[params.mimeType];
  if (!ext) {
    throw new Error(`Unsupported attachment MIME type: ${params.mimeType}`);
  }
  const id = params.objectId ?? randomUUID();
  return `${params.organizationId}/${params.entityId}/${id}.${ext}`;
}

export interface SignedAttachmentAccessResult {
  readonly attachmentId: string;
  readonly bucket: string;
  readonly storagePath: string;
  readonly mode: 'supabase_signed' | 'local_signed_preview';
  readonly signedUrl: string;
  readonly expiresAt: string;
}

/**
 * Authorizes attachment access strictly via PostgreSQL RLS before issuing a short-lived signed URL.
 * Public unsigned storage URLs are never generated.
 */
export async function issueSignedAttachmentReadUrl(params: {
  readonly executor: PostgresExecutor;
  readonly actorUserId: string;
  readonly attachmentId: string;
  readonly supabaseServiceClient?: SupabaseClient | null;
  readonly localSigningSecret?: string;
  readonly ttlSeconds?: number;
}): Promise<SignedAttachmentAccessResult | null> {
  const ttl = Math.max(
    30,
    Math.min(params.ttlSeconds ?? DEFAULT_SIGNED_URL_TTL_SECONDS, MAX_SIGNED_URL_TTL_SECONDS)
  );

  // Step 1: Verify actor can actually read this attachment under PostgreSQL FORCE RLS.
  const attachment = await params.executor.asActor(params.actorUserId, async (tx) => {
    const res = await tx.query<AttachmentRow>(
      'SELECT * FROM public.attachments WHERE id = $1',
      [params.attachmentId]
    );
    return res.rows[0] ?? null;
  });

  if (!attachment) return null;
  if (attachment.storage_bucket !== PRIVATE_STORAGE_BUCKET) {
    throw new Error('Attachment is not located in the required private storage bucket.');
  }
  if (!attachment.storage_path.startsWith(`${attachment.organization_id}/`)) {
    throw new Error('Attachment storage path violates organization prefix isolation.');
  }

  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString();

  // Step 2: Live Supabase Private Storage signed URL when service client is configured.
  if (params.supabaseServiceClient) {
    const { data, error } = await params.supabaseServiceClient.storage
      .from(PRIVATE_STORAGE_BUCKET)
      .createSignedUrl(attachment.storage_path, ttl);
    if (error || !data?.signedUrl) {
      throw new Error(`Failed to sign private storage URL: ${error?.message ?? 'unknown error'}`);
    }
    return {
      attachmentId: attachment.id,
      bucket: attachment.storage_bucket,
      storagePath: attachment.storage_path,
      mode: 'supabase_signed',
      signedUrl: data.signedUrl,
      expiresAt
    };
  }

  // Step 3: Local/offline signed-token URL (requires explicit signing secret, never public/unsigned).
  const secret = params.localSigningSecret;
  if (!secret || secret.length < 16) {
    throw new Error('Private storage signing requires Supabase service credentials or a local signing secret.');
  }
  const expUnix = Math.floor(Date.now() / 1000) + ttl;
  const sig = createHmac('sha256', secret)
    .update(`${attachment.storage_bucket}:${attachment.storage_path}:${params.actorUserId}:${expUnix}`)
    .digest('base64url');

  return {
    attachmentId: attachment.id,
    bucket: attachment.storage_bucket,
    storagePath: attachment.storage_path,
    mode: 'local_signed_preview',
    signedUrl: `/api/storage/signed?path=${encodeURIComponent(attachment.storage_path)}&exp=${expUnix}&sig=${sig}`,
    expiresAt
  };
}
