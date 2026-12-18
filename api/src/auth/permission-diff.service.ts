import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { stableStringify } from '../audit/audit.canonical';

export interface PermissionDiff {
  role: string;
  added: string[];
  removed: string[];
  modified: Record<string, { before: string; after: string }>;
}

export interface RoleDiffReport {
  timestamp: string;
  diffs: PermissionDiff[];
  summary: {
    rolesModified: number;
    permissionsAdded: number;
    permissionsRemoved: number;
  };
}

export interface PermissionChangePreview {
  valid: boolean;
  errors: string[];
  report: RoleDiffReport;
}

export type PermissionDiffRiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export type PermissionDiffWarningCode =
  | 'WILDCARD_ESCALATION'
  | 'MAINTAINER_LOCKOUT'
  | 'CRITICAL_PERMISSION_REMOVED'
  | 'ROLE_REMOVED'
  | 'ROLE_ADDED'
  | 'BROAD_MUTATION';

export interface PermissionDiffWarning {
  code: PermissionDiffWarningCode;
  severity: PermissionDiffRiskLevel;
  role: string;
  permission?: string;
  message: string;
}

export interface PolicyPermissionDiffPreviewRequest {
  /** Optional client-generated idempotency key for safe retries. */
  previewId?: string;
  /** Caller role evaluated for authorization (MAINTAINER or ADMIN required). */
  actorRole: string;
  /** Optional Stellar public key / wallet address of the previewing operator. */
  actorAddress?: string;
  /** Baseline role map; defaults to a read-only copy of DEFAULT_ROLES when omitted. */
  before?: Record<string, string[]>;
  /** Proposed role map to evaluate before applying a policy change. */
  after: Record<string, string[]>;
}

export interface PolicyPermissionDiffPreviewResult {
  previewId: string;
  isReadOnlyConfirmed: true;
  valid: boolean;
  errors: string[];
  report: RoleDiffReport;
  /** Deterministic SHA-256 over canonical before/after/diff state for TOCTOU binding. */
  diffHash: string;
  riskLevel: PermissionDiffRiskLevel;
  warnings: PermissionDiffWarning[];
  /** Mirrors Soroban admin.require_auth() + IntentGuard step-up signing requirement. */
  requiresStepUpIntent: boolean;
  /** True when returned idempotently from the bounded retry cache. */
  replayed: boolean;
}

export interface PermissionPreviewVerificationResult {
  matches: boolean;
  expectedDiffHash: string;
  actualDiffHash: string;
}

const ALLOWED_PREVIEW_ROLES = new Set(['MAINTAINER', 'ADMIN']);
const CRITICAL_PERMISSIONS = new Set([
  '*:*',
  'bond:mature',
  'holder:reconcile',
  'fund:sweep',
  'oracle:register-provider',
]);
const RISK_RANK: Record<PermissionDiffRiskLevel, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};
const MAX_ROLES_PER_POLICY = 64;
const MAX_PERMISSIONS_PER_ROLE = 256;
const MAX_PERMISSION_LENGTH = 128;
const MAX_PREVIEW_ID_LENGTH = 128;
const MAX_PREVIEW_CACHE_ENTRIES = 1_000;
const FORBIDDEN_ROLE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const DEFAULT_ROLES: Record<string, string[]> = {
  MAINTAINER: ['*:*'],
  ISSUER: [
    'bond:create',
    'bond:distribute-coupon',
    'bond:mature',
    'bond:export',
    'project:approve',
    'project:reject',
  ],
  INVESTOR: ['bond:subscribe', 'credit:claim', 'bond:transfer'],
  SETTLEMENT_MANAGER: [
    'holder:reconcile',
    'holder:reindex',
    'fund:sweep',
    'oracle:register-provider',
    'oracle:manage-incident',
  ],
};

interface CachedPreviewEntry {
  requestFingerprint: string;
  result: PolicyPermissionDiffPreviewResult;
}

@Injectable()
export class PermissionDiffService {
  /** Bounded FIFO idempotency cache: previewId -> { requestFingerprint, result }. O(1) lookup/eviction. */
  private readonly previewCache = new Map<string, CachedPreviewEntry>();

  /**
   * Computes deterministic per-role permission diffs.
   * Time: O(R log R + P log P) where R = unique roles, P = total permissions.
   * Space: O(R + P).
   */
  computeRoleDiff(
    before: Record<string, string[]>,
    after: Record<string, string[]>,
  ): PermissionDiff[] {
    const diffs: PermissionDiff[] = [];
    const allRoles = Array.from(
      new Set([...Object.keys(before), ...Object.keys(after)]),
    ).sort();

    for (const role of allRoles) {
      const beforePerms = new Set(before[role] || []);
      const afterPerms = new Set(after[role] || []);

      const added = Array.from(afterPerms)
        .filter((p) => !beforePerms.has(p))
        .sort();
      const removed = Array.from(beforePerms)
        .filter((p) => !afterPerms.has(p))
        .sort();

      if (added.length > 0 || removed.length > 0) {
        diffs.push({
          role,
          added,
          removed,
          modified: {},
        });
      }
    }

    return diffs;
  }

  generateReport(
    before: Record<string, string[]>,
    after: Record<string, string[]>,
  ): RoleDiffReport {
    const diffs = this.computeRoleDiff(before, after);

    const summary = {
      rolesModified: diffs.length,
      permissionsAdded: diffs.reduce((sum, d) => sum + d.added.length, 0),
      permissionsRemoved: diffs.reduce((sum, d) => sum + d.removed.length, 0),
    };

    return {
      timestamp: new Date().toISOString(),
      diffs,
      summary,
    };
  }

  previewRoleChanges(
    before: Record<string, string[]>,
    after: Record<string, string[]>,
  ): PermissionChangePreview {
    const validation = this.validateRoleChanges(before, after);
    return {
      ...validation,
      report: this.generateReport(before, after),
    };
  }

  validateRoleChanges(
    before: Record<string, string[]>,
    after: Record<string, string[]>,
  ): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if (!after || typeof after !== 'object' || Array.isArray(after)) {
      return { valid: false, errors: ['Proposed role map must be a non-null object'] };
    }

    const afterRoles = Object.keys(after);
    if (afterRoles.length > MAX_ROLES_PER_POLICY) {
      errors.push(`Role count exceeds maximum allowed (${MAX_ROLES_PER_POLICY})`);
    }

    for (const role of afterRoles) {
      if (FORBIDDEN_ROLE_KEYS.has(role)) {
        errors.push(`Forbidden role key: ${role}`);
        continue;
      }
      if (!DEFAULT_ROLES[role] && role !== 'CUSTOM') {
        errors.push(`Unknown role: ${role}`);
      }

      const rawPerms = after[role];
      if (!Array.isArray(rawPerms)) {
        errors.push(`Role ${role} permissions must be an array of strings`);
        continue;
      }
      if (rawPerms.length > MAX_PERMISSIONS_PER_ROLE) {
        errors.push(`Role ${role} exceeds maximum permissions (${MAX_PERMISSIONS_PER_ROLE})`);
      }

      const perms = new Set<string>();
      for (const perm of rawPerms) {
        if (typeof perm !== 'string' || !perm.trim() || perm.length > MAX_PERMISSION_LENGTH) {
          errors.push(`Role ${role} contains an invalid permission entry`);
          continue;
        }
        perms.add(perm.trim());
      }
      if (perms.size === 0) {
        errors.push(`Role ${role} has no permissions`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Read-only pre-flight permission-diff preview before policy changes (#726).
   *
   * Enforces role authorization, structural validation, escalation/lockout risk
   * classification, deterministic TOCTOU diff hashing, and bounded idempotent
   * retry semantics without mutating DEFAULT_ROLES or caller inputs.
   *
   * Time: O(R log R + P log P)
   * Space: O(R + P) per call + O(MAX_PREVIEW_CACHE_ENTRIES) bounded retry cache.
   */
  previewBeforePolicyChange(
    request: PolicyPermissionDiffPreviewRequest,
  ): PolicyPermissionDiffPreviewResult {
    const normalizedRole = typeof request?.actorRole === 'string' ? request.actorRole.trim().toUpperCase() : '';
    if (!ALLOWED_PREVIEW_ROLES.has(normalizedRole)) {
      throw new ForbiddenException(
        'Only MAINTAINER or ADMIN roles are authorized to preview policy permission diffs',
      );
    }

    if (!request.after || typeof request.after !== 'object' || Array.isArray(request.after)) {
      throw new BadRequestException('Proposed role permissions ("after") must be an object');
    }
    if (
      request.before !== undefined &&
      (request.before === null || typeof request.before !== 'object' || Array.isArray(request.before))
    ) {
      throw new BadRequestException('Baseline role permissions ("before") must be an object when provided');
    }
    if (
      request.previewId !== undefined &&
      (typeof request.previewId !== 'string' ||
        !request.previewId.trim() ||
        request.previewId.length > MAX_PREVIEW_ID_LENGTH)
    ) {
      throw new BadRequestException(
        `previewId must be a non-empty string of at most ${MAX_PREVIEW_ID_LENGTH} characters`,
      );
    }

    const beforeSnapshot = this.cloneRoleMap(request.before ?? DEFAULT_ROLES);
    const afterSnapshot = this.cloneRoleMap(request.after);
    const beforeFingerprint = this.canonicalRoleMap(beforeSnapshot);
    const afterFingerprint = this.canonicalRoleMap(afterSnapshot);

    const validation = this.validateRoleChanges(beforeSnapshot, afterSnapshot);
    const report = this.generateReport(beforeSnapshot, afterSnapshot);
    const diffHash = this.computeDiffHash(beforeFingerprint, afterFingerprint, report.diffs);
    const requestFingerprint = createHash('sha256')
      .update(
        stableStringify({
          actorRole: normalizedRole,
          diffHash,
        }),
      )
      .digest('hex');

    const previewId = request.previewId?.trim() || `pdiff_${diffHash.slice(0, 16)}`;

    if (request.previewId) {
      const cached = this.previewCache.get(previewId);
      if (cached) {
        if (cached.requestFingerprint !== requestFingerprint) {
          throw new ConflictException(
            `previewId ${previewId} was already used for a different permission-diff payload`,
          );
        }
        return this.clonePreviewResult(cached.result, true);
      }
    }

    const warnings = this.analyzeRisks(beforeSnapshot, afterSnapshot, report.diffs);
    const riskLevel = this.aggregateRiskLevel(warnings, report);
    const requiresStepUpIntent =
      report.summary.rolesModified > 0 || RISK_RANK[riskLevel] >= RISK_RANK.HIGH;

    const result: PolicyPermissionDiffPreviewResult = {
      previewId,
      isReadOnlyConfirmed: true,
      valid: validation.valid,
      errors: validation.errors,
      report,
      diffHash,
      riskLevel,
      warnings,
      requiresStepUpIntent,
      replayed: false,
    };

    if (request.previewId) {
      this.previewCache.set(previewId, {
        requestFingerprint,
        result: this.clonePreviewResult(result, false),
      });
      if (this.previewCache.size > MAX_PREVIEW_CACHE_ENTRIES) {
        const oldestKey = this.previewCache.keys().next().value as string;
        this.previewCache.delete(oldestKey);
      }
    }

    return result;
  }

  /**
   * Constant-time TOCTOU check verifying that the policy state being applied
   * matches the exact `diffHash` produced during preview.
   * Time: O(R log R + P log P). Space: O(R + P).
   */
  verifyPreviewMatchesApply(
    expectedDiffHash: string,
    before: Record<string, string[]>,
    after: Record<string, string[]>,
  ): PermissionPreviewVerificationResult {
    const beforeCanon = this.canonicalRoleMap(this.cloneRoleMap(before));
    const afterCanon = this.canonicalRoleMap(this.cloneRoleMap(after));
    const diffs = this.computeRoleDiff(beforeCanon, afterCanon);
    const actualDiffHash = this.computeDiffHash(beforeCanon, afterCanon, diffs);

    const expectedBuf = Buffer.from(expectedDiffHash || '', 'utf8');
    const actualBuf = Buffer.from(actualDiffHash, 'utf8');
    const matches =
      expectedBuf.length === actualBuf.length && timingSafeEqual(expectedBuf, actualBuf);

    return { matches, expectedDiffHash, actualDiffHash };
  }

  private analyzeRisks(
    before: Record<string, string[]>,
    after: Record<string, string[]>,
    diffs: PermissionDiff[],
  ): PermissionDiffWarning[] {
    const warnings: PermissionDiffWarning[] = [];

    for (const diff of diffs) {
      const existedBefore = Object.prototype.hasOwnProperty.call(before, diff.role);
      const existsAfter = Object.prototype.hasOwnProperty.call(after, diff.role);

      if (!existedBefore && existsAfter) {
        warnings.push({
          code: 'ROLE_ADDED',
          severity: 'MEDIUM',
          role: diff.role,
          message: `Role ${diff.role} is being added with ${diff.added.length} permission(s).`,
        });
      } else if (existedBefore && !existsAfter) {
        warnings.push({
          code: diff.role === 'MAINTAINER' ? 'MAINTAINER_LOCKOUT' : 'ROLE_REMOVED',
          severity: diff.role === 'MAINTAINER' ? 'CRITICAL' : 'HIGH',
          role: diff.role,
          message:
            diff.role === 'MAINTAINER'
              ? 'Removing MAINTAINER role causes administrative lockout.'
              : `Role ${diff.role} is being removed (${diff.removed.length} permission(s) revoked).`,
        });
      }

      for (const perm of diff.added) {
        if (perm === '*:*' && diff.role !== 'MAINTAINER') {
          warnings.push({
            code: 'WILDCARD_ESCALATION',
            severity: 'CRITICAL',
            role: diff.role,
            permission: perm,
            message: `Granting wildcard permission "*:*" to non-MAINTAINER role ${diff.role} is a critical privilege escalation.`,
          });
        }
      }

      for (const perm of diff.removed) {
        if (diff.role === 'MAINTAINER' && perm === '*:*') {
          warnings.push({
            code: 'MAINTAINER_LOCKOUT',
            severity: 'CRITICAL',
            role: diff.role,
            permission: perm,
            message: 'Removing "*:*" from MAINTAINER risks irreversible administrative lockout.',
          });
        } else if (CRITICAL_PERMISSIONS.has(perm)) {
          warnings.push({
            code: 'CRITICAL_PERMISSION_REMOVED',
            severity: 'HIGH',
            role: diff.role,
            permission: perm,
            message: `Removing critical operational permission "${perm}" from ${diff.role}.`,
          });
        }
      }
    }

    const totalChanges = diffs.reduce(
      (sum, d) => sum + d.added.length + d.removed.length,
      0,
    );
    if (diffs.length >= 3 || totalChanges >= 6) {
      warnings.push({
        code: 'BROAD_MUTATION',
        severity: 'HIGH',
        role: '*',
        message: `Broad policy permission change spans ${diffs.length} role(s) and ${totalChanges} permission delta(s).`,
      });
    }

    return warnings;
  }

  private aggregateRiskLevel(
    warnings: PermissionDiffWarning[],
    report: RoleDiffReport,
  ): PermissionDiffRiskLevel {
    let highest: PermissionDiffRiskLevel = report.summary.rolesModified > 0 ? 'MEDIUM' : 'LOW';
    for (const warning of warnings) {
      if (RISK_RANK[warning.severity] > RISK_RANK[highest]) {
        highest = warning.severity;
      }
    }
    return highest;
  }

  private cloneRoleMap(source: Record<string, string[]>): Record<string, string[]> {
    const out: Record<string, string[]> = Object.create(null);
    for (const [role, perms] of Object.entries(source)) {
      if (FORBIDDEN_ROLE_KEYS.has(role)) continue;
      out[role] = Array.isArray(perms) ? [...perms] : (perms as unknown as string[]);
    }
    return out;
  }

  private canonicalRoleMap(source: Record<string, string[]>): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const role of Object.keys(source).sort()) {
      const perms = source[role];
      out[role] = Array.isArray(perms)
        ? Array.from(new Set(perms.filter((p) => typeof p === 'string').map((p) => p.trim()))).sort()
        : [];
    }
    return out;
  }

  private computeDiffHash(
    before: Record<string, string[]>,
    after: Record<string, string[]>,
    diffs: PermissionDiff[],
  ): string {
    return createHash('sha256')
      .update(stableStringify({ before, after, diffs }))
      .digest('hex');
  }

  private clonePreviewResult(
    source: PolicyPermissionDiffPreviewResult,
    replayed: boolean,
  ): PolicyPermissionDiffPreviewResult {
    return {
      ...source,
      replayed,
      errors: [...source.errors],
      warnings: source.warnings.map((w) => ({ ...w })),
      report: {
        timestamp: source.report.timestamp,
        summary: { ...source.report.summary },
        diffs: source.report.diffs.map((d) => ({
          role: d.role,
          added: [...d.added],
          removed: [...d.removed],
          modified: { ...d.modified },
        })),
      },
    };
  }
}
