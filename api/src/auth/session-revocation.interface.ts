/** Claims used by the stale-session / revocation checks (issue: stale sessions). */

import { Permission, Role } from './rbac';

export interface SessionClaims {
  sub: string;
  /** Session version ("epoch") the token was minted at. Absent = 0 (legacy tokens). */
  sv?: number;
  /** Unique session id, shared by the access token and its refresh token. */
  jti?: string;
}

export interface SessionActor {
  walletAddress: string;
  permissions?: string[];
  roles?: string[];
}

/**
 * Authorization rule shared by the service and the HTTP layer:
 * a wallet may always revoke its own sessions; revoking somebody else's
 * requires the `auth:sessions:revoke` permission (or the admin role).
 */
export function canRevokeSessions(actor: SessionActor, target: string): boolean {
  if (!actor?.walletAddress || !target) return false;
  if (actor.walletAddress.toLowerCase() === target.toLowerCase()) return true;
  const permissions = actor.permissions ?? [];
  const roles = actor.roles ?? [];
  return (
    permissions.includes('auth:sessions:revoke') ||
    permissions.includes(Permission.MANAGE_INCIDENTS) ||
    roles.includes(Role.MAINTAINER) ||
    roles.includes('admin') // legacy/external role name
  );
}

export const SESSION_EPOCH_TTL_SECONDS = 30 * 24 * 60 * 60; // longer than refresh lifetime (7d)

/**
 * Security event taxonomy that triggers immediate session invalidation (#721),
 * aligned with Stellar SEP-10 stateful revocation overlays, OWASP Session
 * Management Cheat Sheet, and NIST SP 800-63B authenticator lifecycle guidance.
 */
export const SECURITY_EVENT_TYPES = [
  'KEY_COMPROMISE',
  'ROLE_CHANGE',
  'KYC_REVOKED',
  'SANCTIONS_MATCH',
  'REFRESH_TOKEN_REUSE',
  'SUSPICIOUS_ACTIVITY',
  'ADMIN_LOCKOUT',
] as const;

export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

export type SessionInvalidationScope = 'all_sessions' | 'single_session';

/**
 * Events a wallet owner may self-trigger on their own address (panic / key
 * compromise lockdown). Administrative / compliance events require privileged
 * roles or permissions.
 */
export const SELF_SERVICE_SECURITY_EVENTS: ReadonlySet<SecurityEventType> = new Set<SecurityEventType>([
  'KEY_COMPROMISE',
  'SUSPICIOUS_ACTIVITY',
]);

export interface SecurityEventInvalidationInput {
  /** Deterministic caller-supplied idempotency key for retry-safe deduplication. */
  eventId: string;
  eventType: SecurityEventType;
  targetAddress: string;
  /** Defaults to `'all_sessions'` (wallet epoch bump). */
  scope?: SessionInvalidationScope;
  /** Required when `scope === 'single_session'`. */
  jti?: string;
  reason?: string;
  metadata?: Record<string, unknown>;
}

export interface SecurityEventInvalidationRecord {
  eventId: string;
  eventType: SecurityEventType;
  targetAddress: string;
  scope: SessionInvalidationScope;
  actorAddress: string;
  previousEpoch: number;
  newEpoch: number;
  revokedJti?: string;
  status: 'invalidated' | 'deduplicated';
  invalidatedAt: string;
  reason: string;
}

export interface BatchSecurityInvalidationFailure {
  eventId: string;
  targetAddress: string;
  error: string;
  retryable: boolean;
}

export interface BatchSecurityInvalidationResult {
  succeeded: SecurityEventInvalidationRecord[];
  deduplicated: SecurityEventInvalidationRecord[];
  failed: BatchSecurityInvalidationFailure[];
}

export const SYSTEM_SECURITY_ACTOR: SessionActor = {
  walletAddress: 'system:security-event-handler',
  permissions: ['auth:sessions:revoke', Permission.MANAGE_INCIDENTS],
  roles: [Role.MAINTAINER],
};

/**
 * Authorization rule for security-event session invalidation (#721):
 * - Privileged security/incident operators (`auth:sessions:revoke`,
 *   `manage_incidents`, `maintainer`, `admin`) may trigger any security event
 *   for any target wallet.
 * - A wallet owner may self-trigger self-service containment events
 *   (`KEY_COMPROMISE`, `SUSPICIOUS_ACTIVITY`) on their own address only.
 */
export function canTriggerSecurityInvalidation(
  actor: SessionActor,
  target: string,
  eventType: SecurityEventType,
): boolean {
  if (!actor?.walletAddress || !target) return false;
  const permissions = actor.permissions ?? [];
  const roles = actor.roles ?? [];
  const isPrivileged =
    permissions.includes('auth:sessions:revoke') ||
    permissions.includes(Permission.MANAGE_INCIDENTS) ||
    roles.includes(Role.MAINTAINER) ||
    roles.includes('admin');
  if (isPrivileged) return true;

  const isSelf = actor.walletAddress.toLowerCase() === target.toLowerCase();
  return isSelf && SELF_SERVICE_SECURITY_EVENTS.has(eventType);
}
