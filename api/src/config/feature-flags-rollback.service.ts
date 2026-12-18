import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import {
  FeatureFlag,
  FeatureFlagStatus,
  FeatureFlagsService,
  FeatureRolloutActor,
  SorobanRolloutGuardrail,
} from './feature-flags.service';

export interface HealthMetric {
  name: string;
  value: number;
  threshold: number;
  breached: boolean;
}

export interface RollbackVerification {
  flag: FeatureFlag;
  enabled: boolean;
  enabledAt: number;
  healthMetrics: HealthMetric[];
  lastVerified: number;
  automaticRollbackEnabled: boolean;
  rollbackReason?: string;
  rolledBackAt?: number;
}

export interface AuthorizedReEnableOptions {
  reason?: string;
  /** Re-enable in staged canary mode (10%) rather than jumping straight to 100%. */
  canaryMode?: boolean;
  /** Minimum cooldown window (ms) after automatic rollback before re-enabling. */
  cooldownMs?: number;
  /** Optional idempotency key for safe retries. */
  operationId?: string;
  /** Optional Soroban contract & ledger freshness verification. */
  sorobanGuardrail?: SorobanRolloutGuardrail;
}

const MAX_METRICS_HISTORY_PER_FLAG = 500;
const CRITICAL_INVARIANT_METRICS = new Set(['inconsistent_state_count']);

/**
 * Feature-flag rollout guard with automatic rollback verification (#372, #733).
 *
 * Monitors health metrics during feature rollout and automatically rolls back
 * if thresholds are breached (e.g., error rate > 5%, latency > 500ms, etc).
 *
 * Complexity:
 * - `updateHealthMetrics`, `verifyHealthBeforeRollout`, `authorizedReEnableAfterRollback`:
 *   O(M) where M is the fixed set of 5 health metrics -> O(1) time.
 * - `healthMetricsHistory` is strictly bounded to MAX_METRICS_HISTORY_PER_FLAG per flag.
 */
@Injectable()
export class FeatureFlagsRollbackService {
  private readonly logger = new Logger(FeatureFlagsRollbackService.name);
  private readonly rollbackVerifications = new Map<FeatureFlag, RollbackVerification>();
  private readonly healthMetricsHistory = new Map<FeatureFlag, HealthMetric[][]>();

  constructor(private readonly featureFlagsService: FeatureFlagsService) {
    this.initializeRollbackVerifications();
  }

  private initializeRollbackVerifications(): void {
    for (const flag of Object.values(FeatureFlag)) {
      const isEnabled = this.isFlagCurrentlyActive(flag);
      const envAutoRollback = process.env[`${flag}_AUTO_ROLLBACK`];
      const automaticRollbackEnabled =
        envAutoRollback === undefined ? true : envAutoRollback.toLowerCase() === 'true';

      this.rollbackVerifications.set(flag, {
        flag,
        enabled: isEnabled,
        enabledAt: isEnabled ? Date.now() : 0,
        healthMetrics: this.initializeDefaultMetrics(),
        lastVerified: Date.now(),
        automaticRollbackEnabled,
      });
    }
  }

  private initializeDefaultMetrics(): HealthMetric[] {
    return [
      { name: 'error_rate', value: 0, threshold: 5, breached: false },
      { name: 'p99_latency_ms', value: 0, threshold: 500, breached: false },
      { name: 'memory_usage_percent', value: 0, threshold: 85, breached: false },
      { name: 'database_connection_pool_exhaustion', value: 0, threshold: 95, breached: false },
      { name: 'inconsistent_state_count', value: 0, threshold: 0, breached: false },
    ];
  }

  /**
   * Update health metrics for a feature and verify if rollback is needed.
   * Rejects non-finite or negative metric values without corrupting state.
   */
  updateHealthMetrics(flag: FeatureFlag, metrics: Partial<HealthMetric>[]): boolean {
    const verification = this.rollbackVerifications.get(flag);
    if (!verification) {
      return false;
    }

    if (!Array.isArray(metrics)) {
      throw new BadRequestException('metrics must be an array');
    }

    const updateMap = new Map<string, number>();
    for (const m of metrics) {
      if (!m || typeof m.name !== 'string' || m.name.length === 0) continue;
      if (m.value !== undefined) {
        if (typeof m.value !== 'number' || !Number.isFinite(m.value) || m.value < 0) {
          throw new BadRequestException(`Metric "${m.name}" value must be a non-negative finite number`);
        }
        updateMap.set(m.name, m.value);
      }
    }

    // Keep enabled state synchronized with live FeatureFlagsService state
    if (this.isFlagCurrentlyActive(flag)) {
      verification.enabled = true;
    }

    const updated = verification.healthMetrics.map((existing) => {
      const nextVal = updateMap.get(existing.name);
      if (nextVal !== undefined) {
        return {
          ...existing,
          value: nextVal,
          breached: nextVal > existing.threshold,
        };
      }
      return existing;
    });

    verification.healthMetrics = updated;
    verification.lastVerified = Date.now();

    // Store bounded history for analysis
    let history = this.healthMetricsHistory.get(flag);
    if (!history) {
      history = [];
      this.healthMetricsHistory.set(flag, history);
    }
    if (history.length >= MAX_METRICS_HISTORY_PER_FLAG) {
      history.shift();
    }
    history.push(updated.map((m) => ({ ...m })));

    const hasBreaches = updated.some((m) => m.breached);
    const hasCriticalInvariantBreach = updated.some(
      (m) => m.breached && CRITICAL_INVARIANT_METRICS.has(m.name),
    );

    if (
      hasBreaches &&
      verification.automaticRollbackEnabled &&
      (verification.enabled || hasCriticalInvariantBreach)
    ) {
      this.triggerAutomaticRollback(flag, updated);
      return true;
    }

    return false;
  }

  private triggerAutomaticRollback(flag: FeatureFlag, breachedMetrics: HealthMetric[]): void {
    const verification = this.rollbackVerifications.get(flag)!;
    const breachDetails = breachedMetrics.filter((m) => m.breached).map((m) => `${m.name}=${m.value}`).join(', ');

    verification.enabled = false;
    verification.rolledBackAt = Date.now();
    verification.rollbackReason = `Automatic rollback triggered: ${breachDetails}`;
    this.featureFlagsService.emergencyDisable(flag, verification.rollbackReason);

    this.logger.error(
      `AUTOMATIC ROLLBACK: Feature ${flag} disabled due to health metric breaches: ${breachDetails}`,
    );
  }

  /**
   * Manually verify if a feature should remain enabled based on health checks.
   */
  verifyHealthBeforeRollout(flag: FeatureFlag): { healthy: boolean; issues: string[] } {
    const verification = this.rollbackVerifications.get(flag);
    if (!verification) {
      return { healthy: false, issues: [`Feature ${flag} not found`] };
    }

    const issues = verification.healthMetrics
      .filter((m) => m.breached)
      .map((m) => `${m.name} exceeded: ${m.value} > ${m.threshold}`);

    return {
      healthy: issues.length === 0,
      issues,
    };
  }

  /**
   * Get rollback verification status for a feature.
   */
  getRollbackStatus(flag: FeatureFlag): RollbackVerification | null {
    return this.rollbackVerifications.get(flag) ?? null;
  }

  /**
   * Get all rollback statuses.
   */
  getAllRollbackStatuses(): Record<string, RollbackVerification> {
    const result: Record<string, RollbackVerification> = {};
    for (const [flag, verification] of this.rollbackVerifications) {
      result[flag] = verification;
    }
    return result;
  }

  /**
   * Get health metrics history for analysis.
   */
  getMetricsHistory(flag: FeatureFlag, limit: number = 100): HealthMetric[][] {
    const history = this.healthMetricsHistory.get(flag) ?? [];
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 100;
    return history.slice(Math.max(0, history.length - safeLimit));
  }

  /**
   * Manually re-enable a feature after rollback (requires health verification).
   * Preserves existing contract.
   */
  reEnableAfterRollback(flag: FeatureFlag): { success: boolean; reason?: string } {
    const verification = this.verifyHealthBeforeRollout(flag);
    if (!verification.healthy) {
      return { success: false, reason: `Cannot re-enable: ${verification.issues.join('; ')}` };
    }

    const rollbackStatus = this.rollbackVerifications.get(flag);
    if (rollbackStatus) {
      rollbackStatus.enabled = true;
      rollbackStatus.enabledAt = Date.now();
      rollbackStatus.rollbackReason = undefined;
      this.featureFlagsService.enableFeature(flag, 'Health verification passed after rollback');
      this.logger.log(`Feature ${flag} re-enabled after rollback verification passed`);
    }

    return { success: true };
  }

  /**
   * Authorized, cooldown-guarded, staged re-enablement after automatic rollback (#733).
   * Supports canary recovery (default 10%) and idempotent retries via `operationId`.
   */
  authorizedReEnableAfterRollback(
    flag: FeatureFlag,
    actor: FeatureRolloutActor,
    options: AuthorizedReEnableOptions = {},
  ): { success: boolean; replayed?: boolean; reason?: string } {
    // Enforce RBAC before checking cooldown so unauthorized callers cannot probe rollback timing
    this.featureFlagsService.assertActorAuthorized(actor, false);

    const health = this.verifyHealthBeforeRollout(flag);
    const rollbackStatus = this.rollbackVerifications.get(flag);

    if (
      options.cooldownMs !== undefined &&
      rollbackStatus?.rolledBackAt &&
      Date.now() - rollbackStatus.rolledBackAt < options.cooldownMs
    ) {
      const remaining = options.cooldownMs - (Date.now() - rollbackStatus.rolledBackAt);
      return {
        success: false,
        reason: `Rollback cooldown active: wait ${remaining}ms before re-enabling ${flag}`,
      };
    }

    const transition = this.featureFlagsService.transitionFeature(
      {
        flag,
        action: options.canaryMode ? 'canary' : 'enable',
        reason: options.reason ?? 'Authorized recovery after health verification passed',
        operationId: options.operationId,
        healthGate: health,
        sorobanGuardrail: options.sorobanGuardrail,
      },
      actor,
    );

    if (rollbackStatus && !transition.replayed) {
      rollbackStatus.enabled = true;
      rollbackStatus.enabledAt = Date.now();
      rollbackStatus.rollbackReason = undefined;
    }

    return { success: true, replayed: transition.replayed };
  }

  private isFlagCurrentlyActive(flag: FeatureFlag): boolean {
    const state = this.featureFlagsService.getAllFlags()[flag];
    return state?.status === FeatureFlagStatus.ENABLED;
  }
}
