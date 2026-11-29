import { createHmac, timingSafeEqual } from 'node:crypto';
import type { MembershipRole, SupportedLanguage } from '../db/types.ts';

export const MAX_SESSION_TICKET_TTL_SECONDS = 300;
export const DEFAULT_SESSION_TICKET_TTL_SECONDS = 120;

export interface VoiceGatewaySessionClaims {
  readonly sessionId: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly username: string;
  readonly role: MembershipRole;
  readonly calleeType: 'ai_agent' | 'platform_user';
  readonly calleeUserId: string | null;
  readonly language: SupportedLanguage;
  readonly iat: number;
  readonly exp: number;
}

export function signVoiceGatewayTicket(
  claims: Omit<VoiceGatewaySessionClaims, 'iat' | 'exp'>,
  signingSecret: string,
  ttlSeconds = DEFAULT_SESSION_TICKET_TTL_SECONDS
): { readonly ticket: string; readonly expiresAt: string } {
  if (!signingSecret || signingSecret.length < 16) {
    throw new Error('Audio gateway signing secret must be at least 16 characters.');
  }
  const safeTtl = Math.max(15, Math.min(ttlSeconds, MAX_SESSION_TICKET_TTL_SECONDS));
  const nowSec = Math.floor(Date.now() / 1000);
  const fullClaims: VoiceGatewaySessionClaims = {
    ...claims,
    iat: nowSec,
    exp: nowSec + safeTtl
  };
  const payload = Buffer.from(JSON.stringify(fullClaims), 'utf8').toString('base64url');
  const signature = createHmac('sha256', signingSecret).update(payload).digest('base64url');
  return {
    ticket: `${payload}.${signature}`,
    expiresAt: new Date(fullClaims.exp * 1000).toISOString()
  };
}

export function verifyVoiceGatewayTicket(
  ticket: string,
  signingSecret: string,
  nowMs = Date.now()
): VoiceGatewaySessionClaims | null {
  if (!ticket || !signingSecret || signingSecret.length < 16) return null;
  const parts = ticket.split('.');
  if (parts.length !== 2) return null;
  const [payload, providedSig] = parts;
  if (!payload || !providedSig) return null;

  const expectedSig = createHmac('sha256', signingSecret).update(payload).digest('base64url');
  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8')
    ) as VoiceGatewaySessionClaims;
    const nowSec = Math.floor(nowMs / 1000);
    if (
      !parsed.sessionId ||
      !parsed.organizationId ||
      !parsed.userId ||
      !parsed.exp ||
      parsed.exp <= nowSec
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}
