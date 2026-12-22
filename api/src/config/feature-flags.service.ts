import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { stableStringify } from '../audit/audit.canonical';

export enum FeatureFlag {
  ENABLE_SECONDARY_MARKET = 'ENABLE_SECONDARY_MARKET',
  ENABLE_AUTO_COUPON_DISTRIBUTION = 'ENABLE_AUTO_COUPON_DISTRIBUTION',
  ENABLE_INVESTOR_REDEMPTION = 'ENABLE_INVESTOR_REDEMPTION',
  ENABLE_GOVERNANCE_PROPOSALS = 'ENABLE_GOVERNANCE_PROPOSALS',
}

export enum FeatureFlagStatus {
  DISABLED = 'disabled',
  ENABLED = 'enabled',
  DEGRADED = 'degraded',
  EMERGENCY = 'emergency',
}

export type FeatureRolloutStage = 'OFF' | 'CANARY' | 'GRADUAL' | 'FULL' | 'EMERGENCY';

export interface FeatureFlagState {
  flag: FeatureFlag;
  status: FeatureFlagStatus;
  canary?: boolean; // Canary deployment: 10% sampling
  rolloutPercentage?: number; // 0..100 monotonic cohort rollout percentage
  stage?: FeatureRolloutStage;
  enabledAt?: number;
  emergencyDisabledAt?: number;
  updatedBy?: string;
  version?: number;
  reason?: string;
}

export interface FeatureRolloutActor {
  id: string;
  role?: string;
  permissions?: readonly string[];
}

export interface SorobanRolloutGuardrail {
  /** Whether the target Soroban contract Wasm/instance passed verification. */
  contractVerified?: boolean;
  /** Observed Soroban RPC ledger lag in ledgers (each ledger ~5s on Stellar). */
  ledgerLagLedgers?: number;
  /** Maximum acceptable ledger lag before blocking rollout promotion (default: 12 ~60s). */
  maxAllowedLedgerLag?: number;
}

export interface FeatureRolloutTransitionRequest {
  flag: FeatureFlag;
  action: 'enable' | 'canary' | 'set_percentage' | 'disable' | 'emergency_disable';
  rolloutPercentage?: number;
  reason: string;
  operationId?: string;
  healthGate?: { healthy: boolean; issues?: string[] };
  sorobanGuardrail?: SorobanRolloutGuardrail;
}

export interface FeatureRolloutTransitionResult {
  operationId: string;
  flag: FeatureFlag;
  action: FeatureRolloutTransitionRequest['action'] | 'rollback';
  previousState: FeatureFlagState;
  currentState: FeatureFlagState;
  replayed: boolean;
  timestamp: string;
}

export interface FeatureEvaluationResult {
  flag: FeatureFlag;
  enabled: boolean;
  status: FeatureFlagStatus;
  stage: FeatureRolloutStage;
  rolloutPercentage: number;
  bucket?: number;
  reason: string;
}

export interface FeatureFlagAuditEntry {
  timestamp: string;
  flag: FeatureFlag;
  action: string;
  actorId?: string;
  operationId?: string;
  rolloutPercentage?: number;
  reason?: string;
}

interface IdempotencyRecord {
  digest: string;
  result: FeatureRolloutTransitionResult;
}

const DEFAULT_FLAGS: Record<FeatureFlag, boolean> = {
  [FeatureFlag.ENABLE_SECONDARY_MARKET]: false,
  [FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION]: false,
  [FeatureFlag.ENABLE_INVESTOR_REDEMPTION]: false,
  [FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS]: false,
};

const VALID_FLAGS = new Set<string>(Object.values(FeatureFlag));
const VALID_STATUSES = new Set<string>(Object.values(FeatureFlagStatus));
const ROLLOUT_ADMIN_ROLES = new Set(['maintainer', 'admin']);
const EMERGENCY_DISABLE_ROLES = new Set(['maintainer', 'admin', 'settlement_manager']);
const ROLLOUT_ADMIN_PERMISSIONS = new Set(['manage_feature_flags']);
const EMERGENCY_DISABLE_PERMISSIONS = new Set(['manage_feature_flags', 'manage_incidents']);

const DEFAULT_CANARY_PERCENTAGE = 10;
const DEFAULT_MAX_LEDGER_LAG = 12;
const MAX_AUDIT_LOG_ENTRIES = 1000;
const MAX_SNAPSHOTS_PER_FLAG = 20;
const MAX_IDEMPOTENCY_ENTRIES = 256;

/**
 * Feature rollout guardrails with progressive enablement, deterministic cohort
 * bucketing, Soroban health gates, RBAC authorization, idempotent retries, and
 * emergency/snapshot rollback (#425, #733).
 *
 * Complexity:
 * - `isEnabled`, `evaluate`, `rollbackFeatureState`: O(1) time, O(1) space.
 * - `transitionFeature`: O(1) amortized with bounded audit/snapshot/idempotency stores.
 */
@Injectable()
export class FeatureFlagsService {
  private readonly logger = new Logger(FeatureFlagsService.name);
  private readonly flagStates = new Map<FeatureFlag, FeatureFlagState>();
  private readonly auditLog: FeatureFlagAuditEntry[] = [];
  private readonly rollbackSnapshots = new Map<FeatureFlag, FeatureFlagState[]>();
  private readonly idempotencyCache = new Map<string, IdempotencyRecord>();

  constructor() {
    this.initializeFlags();
  }

  private initializeFlags(): void {
    for (const flag of Object.values(FeatureFlag)) {
      const envValue = process.env[flag];
      const rawEnvStatus = process.env[`${flag}_STATUS`];
      const envStatus =
        rawEnvStatus && VALID_STATUSES.has(rawEnvStatus)
          ? (rawEnvStatus as FeatureFlagStatus)
          : undefined;
      const canary = process.env[`${flag}_CANARY`]?.toLowerCase() === 'true';

      const status: FeatureFlagStatus =
        envStatus || (envValue && envValue.toLowerCase() !== 'false' ? FeatureFlagStatus.ENABLED : FeatureFlagStatus.DISABLED);
      const isCanary = canary && status === FeatureFlagStatus.ENABLED;
      const rolloutPercentage =
        status !== FeatureFlagStatus.ENABLED ? 0 : isCanary ? DEFAULT_CANARY_PERCENTAGE : 100;

      const state: FeatureFlagState = {
        flag,
        status,
        canary: isCanary,
        rolloutPercentage,
        stage: this.deriveStage(status, rolloutPercentage),
        enabledAt: status === FeatureFlagStatus.ENABLED ? Date.now() : undefined,
        version: 1,
      };

      this.flagStates.set(flag, state);
      this.logger.log(`Initialized ${flag}: ${status}${isCanary ? ' (canary)' : ''}`);
    }
  }

  /**
   * Check if a feature is enabled for the given user context in O(1).
   * Fails closed for DISABLED, DEGRADED, EMERGENCY, or unknown flags.
   */
  isEnabled(flag: FeatureFlag, userId?: string): boolean {
    return this.evaluate(flag, { userId }).enabled;
  }

  /**
   * Deterministic, explainable flag evaluation with uniform FNV-1a cohort bucketing.
   * Users enabled at a lower percentage remain enabled as percentage increases (sticky cohorts).
   */
  evaluate(
    flag: FeatureFlag,
    context?: { userId?: string; allowlistedUsers?: ReadonlySet<string> },
  ): FeatureEvaluationResult {
    const state = this.flagStates.get(flag);
    if (!state) {
      const fallback = DEFAULT_FLAGS[flag] ?? false;
      return {
        flag,
        enabled: fallback,
        status: FeatureFlagStatus.DISABLED,
        stage: 'OFF',
        rolloutPercentage: 0,
        reason: 'Unknown flag; failed closed to default state',
      };
    }

    const percentage = this.effectivePercentage(state);
    const stage = this.deriveStage(state.status, percentage);

    if (state.status === FeatureFlagStatus.DISABLED || state.status === FeatureFlagStatus.EMERGENCY) {
      return {
        flag,
        enabled: false,
        status: state.status,
        stage,
        rolloutPercentage: 0,
        reason: state.status === FeatureFlagStatus.EMERGENCY
          ? `Feature emergency-disabled: ${state.reason ?? 'incident active'}`
          : 'Feature is disabled',
      };
    }

    if (state.status === FeatureFlagStatus.DEGRADED) {
      return {
        flag,
        enabled: false,
        status: state.status,
        stage,
        rolloutPercentage: 0,
        reason: 'Feature is degraded; failing closed',
      };
    }

    if (context?.userId && context.allowlistedUsers?.has(context.userId)) {
      return {
        flag,
        enabled: true,
        status: state.status,
        stage,
        rolloutPercentage: percentage,
        reason: 'User explicitly allowlisted for rollout cohort',
      };
    }

    if (percentage >= 100 && !state.canary) {
      return {
        flag,
        enabled: true,
        status: state.status,
        stage: 'FULL',
        rolloutPercentage: 100,
        reason: 'Feature fully enabled (100%)',
      };
    }

    if (percentage <= 0) {
      return {
        flag,
        enabled: false,
        status: state.status,
        stage: 'OFF',
        rolloutPercentage: 0,
        reason: 'Rollout percentage is 0%',
      };
    }

    if (!context?.userId || context.userId.trim().length === 0) {
      return {
        flag,
        enabled: false,
        status: state.status,
        stage,
        rolloutPercentage: percentage,
        reason: 'Partial/canary rollout requires a non-empty userId for deterministic bucketing',
      };
    }

    const bucket = this.computeCohortBucket(flag, context.userId);
    const threshold = Math.round(percentage * 100); // basis points 0..10000
    const enabled = bucket < threshold;
    return {
      flag,
      enabled,
      status: state.status,
      stage,
      rolloutPercentage: percentage,
      bucket,
      reason: enabled
        ? `User bucket ${bucket} < ${threshold} (${percentage}% rollout)`
        : `User bucket ${bucket} >= ${threshold} (${percentage}% rollout)`,
    };
  }

  /** Fail closed at a feature boundary when rollout or emergency state disallows access. */
  assertEnabled(flag: FeatureFlag, userId?: string): void {
    if (!this.isEnabled(flag, userId)) {
      throw new ServiceUnavailableException(`Feature ${flag} is not currently available`);
    }
  }

  /**
   * Authorized, guarded rollout transition with health gates, Soroban contract/ledger
   * guardrails, snapshot capture, and idempotent retry handling (#733).
   */
  transitionFeature(
    request: FeatureRolloutTransitionRequest,
    actor: FeatureRolloutActor,
  ): FeatureRolloutTransitionResult {
    this.assertAuthorizedActor(actor, request?.action === 'emergency_disable');

    if (!request || !VALID_FLAGS.has(request.flag)) {
      throw new BadRequestException(`Unknown feature flag: ${String(request?.flag)}`);
    }
    if (typeof request.reason !== 'string' || request.reason.trim().length === 0) {
      throw new BadRequestException('A non-empty operational reason is required for feature transitions');
    }

    const targetPercentage = this.resolveTargetPercentage(request);
    const operationId = request.operationId?.trim() || randomUUID();
    const digest = this.computeTransitionDigest(request, targetPercentage);

    if (request.operationId) {
      const existing = this.idempotencyCache.get(operationId);
      if (existing) {
        if (existing.digest !== digest) {
          throw new ConflictException(
            `Feature transition operationId "${operationId}" was already used with different parameters`,
          );
        }
        return {
          ...existing.result,
          previousState: { ...existing.result.previousState },
          currentState: { ...existing.result.currentState },
          replayed: true,
        };
      }
    }

    const current = this.cloneState(this.getOrCreateState(request.flag));
    const isPromotion = request.action === 'enable' || request.action === 'canary' ||
      (request.action === 'set_percentage' && targetPercentage > 0);

    if (isPromotion) {
      // Recovering from EMERGENCY requires explicit passing healthGate
      if (current.status === FeatureFlagStatus.EMERGENCY) {
        if (!request.healthGate || !request.healthGate.healthy) {
          throw new ConflictException(
            `Feature ${request.flag} is in EMERGENCY state; explicit passing healthGate is required before re-enabling`,
          );
        }
      }

      // If healthGate is supplied on any promotion, it must be healthy
      if (request.healthGate && !request.healthGate.healthy) {
        const issues = request.healthGate.issues?.join('; ') || 'health check failed';
        throw new ConflictException(`Rollout guardrail blocked promotion of ${request.flag}: ${issues}`);
      }

      // Optional Soroban contract & ledger freshness guardrail
      if (request.sorobanGuardrail) {
        this.assertSorobanGuardrail(request.flag, request.sorobanGuardrail);
      }
    }

    this.pushRollbackSnapshot(request.flag, current);

    const now = Date.now();
    const nextState: FeatureFlagState = {
      ...current,
      updatedBy: actor.id,
      version: (current.version ?? 1) + 1,
      reason: request.reason.trim(),
    };

    switch (request.action) {
      case 'enable':
        nextState.status = FeatureFlagStatus.ENABLED;
        nextState.canary = false;
        nextState.rolloutPercentage = 100;
        nextState.stage = 'FULL';
        nextState.enabledAt = now;
        break;
      case 'canary':
        nextState.status = FeatureFlagStatus.ENABLED;
        nextState.canary = true;
        nextState.rolloutPercentage = targetPercentage;
        nextState.stage = 'CANARY';
        nextState.enabledAt = now;
        break;
      case 'set_percentage':
        if (targetPercentage === 0) {
          nextState.status = FeatureFlagStatus.DISABLED;
          nextState.canary = false;
          nextState.rolloutPercentage = 0;
          nextState.stage = 'OFF';
        } else {
          nextState.status = FeatureFlagStatus.ENABLED;
          nextState.canary = targetPercentage < 100;
          nextState.rolloutPercentage = targetPercentage;
          nextState.stage = this.deriveStage(FeatureFlagStatus.ENABLED, targetPercentage);
          nextState.enabledAt = current.enabledAt ?? now;
        }
        break;
      case 'disable':
        nextState.status = FeatureFlagStatus.DISABLED;
        nextState.canary = false;
        nextState.rolloutPercentage = 0;
        nextState.stage = 'OFF';
        break;
      case 'emergency_disable':
        nextState.status = FeatureFlagStatus.EMERGENCY;
        nextState.canary = false;
        nextState.rolloutPercentage = 0;
        nextState.stage = 'EMERGENCY';
        nextState.emergencyDisabledAt = now;
        break;
    }

    this.flagStates.set(request.flag, nextState);
    const timestamp = new Date(now).toISOString();

    this.appendAudit({
      timestamp,
      flag: request.flag,
      action: this.auditActionFor(request.action),
      actorId: actor.id,
      operationId,
      rolloutPercentage: nextState.rolloutPercentage,
      reason: nextState.reason,
    });

    const result: FeatureRolloutTransitionResult = {
      operationId,
      flag: request.flag,
      action: request.action,
      previousState: current,
      currentState: this.cloneState(nextState),
      replayed: false,
      timestamp,
    };

    if (request.operationId) {
      this.storeIdempotency(operationId, digest, result);
    }

    return result;
  }

  /**
   * Roll back a feature flag to its exact previous state snapshot in O(1) time.
   * Requires maintainer/admin authorization and supports idempotent retry.
   */
  rollbackFeatureState(
    flag: FeatureFlag,
    actor: FeatureRolloutActor,
    reason: string = 'Manual state rollback',
    operationId?: string,
  ): FeatureRolloutTransitionResult {
    this.assertAuthorizedActor(actor, false);

    if (!VALID_FLAGS.has(flag)) {
      throw new BadRequestException(`Unknown feature flag: ${String(flag)}`);
    }
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new BadRequestException('Rollback reason must be non-empty');
    }

    const opId = operationId?.trim() || randomUUID();
    const digest = createHash('sha256')
      .update(stableStringify({ action: 'rollback', flag, reason: reason.trim() }))
      .digest('hex');

    if (operationId) {
      const existing = this.idempotencyCache.get(opId);
      if (existing) {
        if (existing.digest !== digest) {
          throw new ConflictException(`Rollback operationId "${opId}" was already used with different parameters`);
        }
        return {
          ...existing.result,
          previousState: { ...existing.result.previousState },
          currentState: { ...existing.result.currentState },
          replayed: true,
        };
      }
    }

    const stack = this.rollbackSnapshots.get(flag);
    if (!stack || stack.length === 0) {
      throw new ConflictException(`No rollback snapshot available for feature ${flag}`);
    }

    const current = this.cloneState(this.getOrCreateState(flag));
    const restored = this.cloneState(stack.pop()!);
    restored.reason = reason.trim();
    restored.updatedBy = actor.id;
    restored.version = (current.version ?? 1) + 1;

    this.flagStates.set(flag, restored);
    const timestamp = new Date().toISOString();

    this.appendAudit({
      timestamp,
      flag,
      action: 'rolled_back',
      actorId: actor.id,
      operationId: opId,
      rolloutPercentage: restored.rolloutPercentage,
      reason: restored.reason,
    });

    const result: FeatureRolloutTransitionResult = {
      operationId: opId,
      flag,
      action: 'rollback',
      previousState: current,
      currentState: this.cloneState(restored),
      replayed: false,
      timestamp,
    };

    if (operationId) {
      this.storeIdempotency(opId, digest, result);
    }

    return result;
  }

  /**
   * Enable a feature (audit recorded). Preserves existing contract.
   */
  enableFeature(flag: FeatureFlag, reason: string = 'Manual rollout'): void {
    const prev = this.cloneState(this.getOrCreateState(flag));
    this.pushRollbackSnapshot(flag, prev);
    const state: FeatureFlagState = {
      ...prev,
      status: FeatureFlagStatus.ENABLED,
      canary: false,
      rolloutPercentage: 100,
      stage: 'FULL',
      enabledAt: Date.now(),
      version: (prev.version ?? 1) + 1,
      reason,
    };
    this.flagStates.set(flag, state);

    this.appendAudit({
      timestamp: new Date().toISOString(),
      flag,
      action: 'enabled',
      rolloutPercentage: 100,
      reason,
    });

    this.logger.log(`Feature ${flag} enabled: ${reason}`);
  }

  /**
   * Enable a feature with canary deployment (10% sampling). Preserves existing contract.
   */
  enableFeatureCanary(flag: FeatureFlag, reason: string = 'Canary rollout'): void {
    const prev = this.cloneState(this.getOrCreateState(flag));
    this.pushRollbackSnapshot(flag, prev);
    const state: FeatureFlagState = {
      ...prev,
      status: FeatureFlagStatus.ENABLED,
      canary: true,
      rolloutPercentage: DEFAULT_CANARY_PERCENTAGE,
      stage: 'CANARY',
      enabledAt: Date.now(),
      version: (prev.version ?? 1) + 1,
      reason,
    };
    this.flagStates.set(flag, state);

    this.appendAudit({
      timestamp: new Date().toISOString(),
      flag,
      action: 'enabled_canary',
      rolloutPercentage: DEFAULT_CANARY_PERCENTAGE,
      reason,
    });

    this.logger.log(`Feature ${flag} enabled in canary mode (10%): ${reason}`);
  }

  /**
   * Disable a feature (e.g., due to health metric breaches). Preserves existing contract.
   */
  disableFeature(flag: FeatureFlag, reason: string = 'Manual disablement'): void {
    const prev = this.cloneState(this.getOrCreateState(flag));
    this.pushRollbackSnapshot(flag, prev);
    const state: FeatureFlagState = {
      ...prev,
      status: FeatureFlagStatus.DISABLED,
      canary: false,
      rolloutPercentage: 0,
      stage: 'OFF',
      version: (prev.version ?? 1) + 1,
      reason,
    };
    this.flagStates.set(flag, state);

    this.appendAudit({
      timestamp: new Date().toISOString(),
      flag,
      action: 'disabled',
      rolloutPercentage: 0,
      reason,
    });

    this.logger.log(`Feature ${flag} disabled: ${reason}`);
  }

  /**
   * Emergency disablement: triggered by health checks or operational decisions.
   * Differs from disableFeature by marking the flag as emergency-disabled in audit.
   */
  emergencyDisable(flag: FeatureFlag, reason: string = 'Emergency incident'): void {
    const prev = this.cloneState(this.getOrCreateState(flag));
    this.pushRollbackSnapshot(flag, prev);
    const state: FeatureFlagState = {
      ...prev,
      status: FeatureFlagStatus.EMERGENCY,
      canary: false,
      rolloutPercentage: 0,
      stage: 'EMERGENCY',
      emergencyDisabledAt: Date.now(),
      version: (prev.version ?? 1) + 1,
      reason,
    };
    this.flagStates.set(flag, state);

    this.appendAudit({
      timestamp: new Date().toISOString(),
      flag,
      action: 'emergency_disabled',
      rolloutPercentage: 0,
      reason,
    });

    this.logger.error(`EMERGENCY: Feature ${flag} disabled: ${reason}`);
  }

  /**
   * Get current state of all flags (defensive shallow copies).
   */
  getAllFlags(): Record<string, FeatureFlagState> {
    const result: Record<string, FeatureFlagState> = {};
    for (const flag of Object.values(FeatureFlag)) {
      result[flag] = this.cloneState(this.getOrCreateState(flag));
    }
    return result;
  }

  /**
   * Get audit log (read-only slice).
   */
  getAuditLog(): FeatureFlagAuditEntry[] {
    return this.auditLog.map((entry) => ({ ...entry }));
  }

  /**
   * Get audit log for a specific flag.
   */
  getFlagAuditLog(flag: FeatureFlag): FeatureFlagAuditEntry[] {
    return this.auditLog.filter((entry) => entry.flag === flag).map((entry) => ({ ...entry }));
  }

  /**
   * Number of available rollback snapshots for a flag in O(1).
   */
  getRollbackSnapshotDepth(flag: FeatureFlag): number {
    return this.rollbackSnapshots.get(flag)?.length ?? 0;
  }

  /**
   * Public authorization check for sibling rollout guardrails (e.g. rollback cooldown gates)
   * so unauthorized callers fail closed before observing internal rollout timing.
   */
  assertActorAuthorized(actor: FeatureRolloutActor | undefined, allowEmergencyRole: boolean = false): void {
    this.assertAuthorizedActor(actor, allowEmergencyRole);
  }

  private assertAuthorizedActor(actor: FeatureRolloutActor | undefined, allowEmergencyRole: boolean): void {
    if (!actor || typeof actor.id !== 'string' || actor.id.trim().length === 0) {
      throw new ForbiddenException('Authenticated operator identity is required for feature rollout transitions');
    }
    const allowedRoles = allowEmergencyRole ? EMERGENCY_DISABLE_ROLES : ROLLOUT_ADMIN_ROLES;
    const allowedPerms = allowEmergencyRole ? EMERGENCY_DISABLE_PERMISSIONS : ROLLOUT_ADMIN_PERMISSIONS;

    const roleOk = typeof actor.role === 'string' && allowedRoles.has(actor.role.toLowerCase());
    const permOk =
      Array.isArray(actor.permissions) &&
      actor.permissions.some((p) => typeof p === 'string' && allowedPerms.has(p));

    if (!roleOk && !permOk) {
      throw new ForbiddenException(
        `Actor "${actor.id}" is not authorized to modify feature rollout guardrails`,
      );
    }
  }

  private assertSorobanGuardrail(flag: FeatureFlag, guardrail: SorobanRolloutGuardrail): void {
    if (guardrail.contractVerified === false) {
      throw new ConflictException(
        `Rollout guardrail blocked ${flag}: Soroban contract verification has not passed`,
      );
    }
    if (guardrail.ledgerLagLedgers !== undefined) {
      if (!Number.isFinite(guardrail.ledgerLagLedgers) || guardrail.ledgerLagLedgers < 0) {
        throw new BadRequestException('ledgerLagLedgers must be a non-negative finite number');
      }
      const maxLag = guardrail.maxAllowedLedgerLag ?? DEFAULT_MAX_LEDGER_LAG;
      if (!Number.isFinite(maxLag) || maxLag < 0) {
        throw new BadRequestException('maxAllowedLedgerLag must be a non-negative finite number');
      }
      if (guardrail.ledgerLagLedgers > maxLag) {
        throw new ConflictException(
          `Rollout guardrail blocked ${flag}: Soroban ledger lag (${guardrail.ledgerLagLedgers}) exceeds max allowed (${maxLag})`,
        );
      }
    }
  }

  private resolveTargetPercentage(request: FeatureRolloutTransitionRequest): number {
    switch (request.action) {
      case 'enable':
        return 100;
      case 'canary': {
        const pct = request.rolloutPercentage ?? DEFAULT_CANARY_PERCENTAGE;
        if (!Number.isFinite(pct) || pct <= 0 || pct > 50) {
          throw new BadRequestException('Canary rolloutPercentage must be a finite number in (0, 50]');
        }
        return pct;
      }
      case 'set_percentage': {
        const pct = request.rolloutPercentage;
        if (pct === undefined || !Number.isFinite(pct) || pct < 0 || pct > 100) {
          throw new BadRequestException('set_percentage requires a finite rolloutPercentage in [0, 100]');
        }
        return pct;
      }
      case 'disable':
      case 'emergency_disable':
        return 0;
      default:
        throw new BadRequestException(`Unsupported rollout action: ${String((request as any).action)}`);
    }
  }

  private effectivePercentage(state: FeatureFlagState): number {
    if (state.status !== FeatureFlagStatus.ENABLED) return 0;
    if (typeof state.rolloutPercentage === 'number' && Number.isFinite(state.rolloutPercentage)) {
      return Math.max(0, Math.min(100, state.rolloutPercentage));
    }
    return state.canary ? DEFAULT_CANARY_PERCENTAGE : 100;
  }

  private deriveStage(status: FeatureFlagStatus, percentage: number): FeatureRolloutStage {
    if (status === FeatureFlagStatus.EMERGENCY) return 'EMERGENCY';
    if (status !== FeatureFlagStatus.ENABLED || percentage <= 0) return 'OFF';
    if (percentage <= 15) return 'CANARY';
    if (percentage < 100) return 'GRADUAL';
    return 'FULL';
  }

  private auditActionFor(action: FeatureRolloutTransitionRequest['action']): string {
    switch (action) {
      case 'enable':
        return 'enabled';
      case 'canary':
        return 'enabled_canary';
      case 'set_percentage':
        return 'rollout_percentage_updated';
      case 'disable':
        return 'disabled';
      case 'emergency_disable':
        return 'emergency_disabled';
    }
  }

  private getOrCreateState(flag: FeatureFlag): FeatureFlagState {
    const existing = this.flagStates.get(flag);
    if (existing) return existing;
    return {
      flag,
      status: FeatureFlagStatus.DISABLED,
      canary: false,
      rolloutPercentage: 0,
      stage: 'OFF',
      version: 1,
    };
  }

  private cloneState(state: FeatureFlagState): FeatureFlagState {
    return { ...state };
  }

  private pushRollbackSnapshot(flag: FeatureFlag, state: FeatureFlagState): void {
    let stack = this.rollbackSnapshots.get(flag);
    if (!stack) {
      stack = [];
      this.rollbackSnapshots.set(flag, stack);
    }
    if (stack.length >= MAX_SNAPSHOTS_PER_FLAG) {
      stack.shift();
    }
    stack.push(this.cloneState(state));
  }

  private appendAudit(entry: FeatureFlagAuditEntry): void {
    if (this.auditLog.length >= MAX_AUDIT_LOG_ENTRIES) {
      this.auditLog.shift();
    }
    this.auditLog.push(entry);
  }

  private storeIdempotency(
    operationId: string,
    digest: string,
    result: FeatureRolloutTransitionResult,
  ): void {
    if (this.idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES && !this.idempotencyCache.has(operationId)) {
      const oldestKey = this.idempotencyCache.keys().next().value;
      if (oldestKey !== undefined) this.idempotencyCache.delete(oldestKey);
    }
    this.idempotencyCache.set(operationId, {
      digest,
      result: {
        ...result,
        previousState: { ...result.previousState },
        currentState: { ...result.currentState },
      },
    });
  }

  private computeTransitionDigest(
    request: FeatureRolloutTransitionRequest,
    targetPercentage: number,
  ): string {
    return createHash('sha256')
      .update(
        stableStringify({
          flag: request.flag,
          action: request.action,
          rolloutPercentage: targetPercentage,
          reason: request.reason.trim(),
        }),
      )
      .digest('hex');
  }

  /**
   * FNV-1a 32-bit unsigned hash mapped uniformly into [0, 9999] basis points.
   * Time: O(L), Space: O(1).
   */
  private computeCohortBucket(flag: FeatureFlag, userId: string): number {
    const key = `${flag}:${userId}`;
    let hash = 0x811c9dc5;
    for (let i = 0; i < key.length; i++) {
      hash ^= key.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0) % 10_000;
  }
}
