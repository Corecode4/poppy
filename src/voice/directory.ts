import type { ActorMembership, MembershipRole, PostgresExecutor } from '../db/types.ts';

export const AI_AGENT_USERNAME = 'poppy_ai';

export interface DirectoryEntry {
  readonly username: string;
  readonly displayName: string;
  readonly calleeType: 'ai_agent' | 'platform_user';
  readonly userId: string | null;
  readonly role: MembershipRole | 'ai_agent';
  readonly callable: boolean;
  readonly reasonIfUncallable: string | null;
}

export interface AuthorizedCallTarget {
  readonly allowed: boolean;
  readonly calleeType: 'ai_agent' | 'platform_user';
  readonly calleeUserId: string | null;
  readonly calleeUsername: string;
  readonly reasonCode: string;
  readonly reason: string;
}

const USERNAME_PATTERN = /^[a-z0-9_]{3,24}$/;

export function normalizeUsername(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^@/, '');
}

/**
 * Lists organization-scoped callable targets: @poppy_ai plus active platform users in the SAME organization.
 * Strictly prevents cross-organization directory discovery.
 */
export async function listOrganizationDirectory(
  executor: PostgresExecutor,
  actor: ActorMembership
): Promise<readonly DirectoryEntry[]> {
  const entries: DirectoryEntry[] = [
    {
      username: AI_AGENT_USERNAME,
      displayName: 'Poppy AI Assistant',
      calleeType: 'ai_agent',
      userId: null,
      role: 'ai_agent',
      callable: true,
      reasonIfUncallable: null
    }
  ];

  // Query active members strictly scoped to actor.organizationId.
  // Tenants may only call @poppy_ai or managers who opted in; managers/contractors may call opted-in org peers.
  const allowedTargetRoles: readonly MembershipRole[] =
    actor.role === 'tenant'
      ? ['owner', 'manager']
      : ['owner', 'manager', 'contractor', 'tenant'];

  const res = await executor.query<{
    user_id: string;
    username: string;
    full_name: string;
    role: MembershipRole;
    allow_ai_calls: boolean;
    is_active: boolean;
  }>(
    `SELECT p.id AS user_id, p.username, p.full_name, m.role, p.allow_ai_calls, p.is_active
     FROM public.memberships m
     JOIN public.profiles p ON p.id = m.user_id
     WHERE m.organization_id = $1
       AND m.status = 'active'
       AND p.id <> $2
       AND m.role = ANY($3::text[])
     ORDER BY p.username ASC`,
    [actor.organizationId, actor.userId, allowedTargetRoles]
  );

  for (const row of res.rows) {
    const callable = Boolean(row.is_active && row.allow_ai_calls);
    entries.push({
      username: row.username,
      displayName: row.full_name,
      calleeType: 'platform_user',
      userId: row.user_id,
      role: row.role,
      callable,
      reasonIfUncallable: !row.is_active
        ? 'Account inactive'
        : !row.allow_ai_calls
          ? 'User has disabled incoming in-app calls'
          : null
    });
  }

  return entries;
}

/**
 * Authorizes an in-app username call strictly within the caller's organization.
 * Prevents cross-organization dialing, self-calls, unwanted calls to opted-out users,
 * and concurrent double-ringing on the same target.
 */
export async function authorizeCallTarget(
  executor: PostgresExecutor,
  actor: ActorMembership,
  rawTargetUsername: string
): Promise<AuthorizedCallTarget> {
  const username = normalizeUsername(rawTargetUsername);
  if (!USERNAME_PATTERN.test(username)) {
    return {
      allowed: false,
      calleeType: 'platform_user',
      calleeUserId: null,
      calleeUsername: username,
      reasonCode: 'INVALID_USERNAME',
      reason: 'Enter a valid Poppy username (3-24 lowercase letters, digits, or underscores).'
    };
  }

  if (username === AI_AGENT_USERNAME) {
    return {
      allowed: true,
      calleeType: 'ai_agent',
      calleeUserId: null,
      calleeUsername: AI_AGENT_USERNAME,
      reasonCode: 'AI_AGENT_ALLOWED',
      reason: 'Authenticated organization member authorized to call Poppy AI.'
    };
  }

  const targetRes = await executor.query<{
    user_id: string;
    username: string;
    role: MembershipRole;
    allow_ai_calls: boolean;
    is_active: boolean;
  }>(
    `SELECT p.id AS user_id, p.username, m.role, p.allow_ai_calls, p.is_active
     FROM public.memberships m
     JOIN public.profiles p ON p.id = m.user_id
     WHERE m.organization_id = $1
       AND m.status = 'active'
       AND p.username = $2`,
    [actor.organizationId, username]
  );

  const target = targetRes.rows[0];
  if (!target) {
    return {
      allowed: false,
      calleeType: 'platform_user',
      calleeUserId: null,
      calleeUsername: username,
      reasonCode: 'TARGET_NOT_IN_ORGANIZATION',
      reason: 'Username was not found in your organization directory.'
    };
  }

  if (target.user_id === actor.userId) {
    return {
      allowed: false,
      calleeType: 'platform_user',
      calleeUserId: target.user_id,
      calleeUsername: target.username,
      reasonCode: 'SELF_CALL_DENIED',
      reason: 'You cannot place an in-app call to your own account.'
    };
  }

  if (actor.role === 'tenant' && target.role !== 'manager' && target.role !== 'owner') {
    return {
      allowed: false,
      calleeType: 'platform_user',
      calleeUserId: target.user_id,
      calleeUsername: target.username,
      reasonCode: 'UNWANTED_CALL_ROLE_BLOCKED',
      reason: 'Tenants may only call Poppy AI or authorized property managers directly.'
    };
  }

  if (!target.is_active || !target.allow_ai_calls) {
    return {
      allowed: false,
      calleeType: 'platform_user',
      calleeUserId: target.user_id,
      calleeUsername: target.username,
      reasonCode: 'CALLEE_NOT_OPTED_IN',
      reason: 'This user has not enabled incoming in-app calls.'
    };
  }

  const activeConflict = await executor.query<{ id: string }>(
    `SELECT id FROM public.call_sessions
     WHERE organization_id = $1
       AND callee_user_id = $2
       AND status IN ('connecting', 'ringing', 'active')
     LIMIT 1`,
    [actor.organizationId, target.user_id]
  );
  if (activeConflict.rows[0]) {
    return {
      allowed: false,
      calleeType: 'platform_user',
      calleeUserId: target.user_id,
      calleeUsername: target.username,
      reasonCode: 'CALLEE_BUSY',
      reason: 'This user already has an active call in progress.'
    };
  }

  return {
    allowed: true,
    calleeType: 'platform_user',
    calleeUserId: target.user_id,
    calleeUsername: target.username,
    reasonCode: 'PLATFORM_USER_ALLOWED',
    reason: 'Authorized organization-scoped username call.'
  };
}
