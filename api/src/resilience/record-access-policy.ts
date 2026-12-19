export type RecordVisibility = 'active' | 'hidden' | 'archived';
export type ActorRole = 'public' | 'investor' | 'owner' | 'auditor' | 'admin';
export type RecordAction = 'read' | 'update' | 'delete' | 'restore';

export interface AccessSubject {
  actorId: string;
  role: ActorRole;
}

export interface ProtectedRecord {
  id: string;
  ownerId: string;
  visibility: RecordVisibility;
}

export interface AccessDecision {
  allowed: boolean;
  statusCode: 200 | 403 | 404 | 409;
  reason: string;
}

/**
 * Evaluates authorization for active, hidden, and archived records (#661).
 *
 * Security invariant: unauthorized reads against `hidden` records return 404
 * (never 403) to avoid leaking record existence.
 */
export function evaluateRecordAccess(
  subject: AccessSubject,
  record: ProtectedRecord,
  action: RecordAction,
): AccessDecision {
  const isOwner = subject.actorId === record.ownerId;
  const isPrivileged = subject.role === 'admin';
  const isAuditor = subject.role === 'auditor';

  if (record.visibility === 'active') {
    if (action === 'read') {
      return { allowed: true, statusCode: 200, reason: 'active_readable' };
    }
    if (action === 'restore') {
      return { allowed: false, statusCode: 409, reason: 'already_active' };
    }
    if (isPrivileged || isOwner) {
      return { allowed: true, statusCode: 200, reason: 'authorized_mutation' };
    }
    return { allowed: false, statusCode: 403, reason: 'forbidden_mutation' };
  }

  if (record.visibility === 'hidden') {
    if (action === 'read') {
      if (isPrivileged || isAuditor || isOwner) {
        return { allowed: true, statusCode: 200, reason: 'hidden_authorized_read' };
      }
      return { allowed: false, statusCode: 404, reason: 'hidden_opaque_not_found' };
    }
    if (action === 'restore') {
      return isPrivileged
        ? { allowed: true, statusCode: 200, reason: 'admin_restore' }
        : { allowed: false, statusCode: 404, reason: 'hidden_opaque_not_found' };
    }
    if (isPrivileged) {
      return { allowed: true, statusCode: 200, reason: 'admin_hidden_mutation' };
    }
    return { allowed: false, statusCode: 404, reason: 'hidden_opaque_not_found' };
  }

  // Archived records are immutable except for admin restore.
  if (action === 'read') {
    if (isPrivileged || isAuditor || isOwner) {
      return { allowed: true, statusCode: 200, reason: 'archived_authorized_read' };
    }
    return { allowed: false, statusCode: 403, reason: 'archived_forbidden' };
  }
  if (action === 'restore') {
    if (isPrivileged) {
      return { allowed: true, statusCode: 200, reason: 'admin_restore' };
    }
    return { allowed: false, statusCode: 403, reason: 'restore_requires_admin' };
  }
  return { allowed: false, statusCode: 409, reason: 'archived_immutable' };
}
