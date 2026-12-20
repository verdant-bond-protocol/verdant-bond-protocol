import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { RedisService } from '../common/services/redis.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  AlertSeverity,
  BondLiabilityBreakdown,
  LiabilityReserveAlertRecord,
  LiabilityReserveAlertService,
  ReserveFundingBreakdown,
} from './liability-reserve-alert.service';

export type DistributionReadinessStatus =
  | 'READY'
  | 'ALERT_WARNING'
  | 'BLOCKED_DEFICIT'
  | 'OVERRIDE_APPROVED';

export interface ScheduledDistributionCheckInput {
  bondId: number;
  periodIndex: number;
  scheduledAt: string | number;
  requiredAmount: bigint | BondLiabilityBreakdown;
  availableReserves: bigint | ReserveFundingBreakdown;
  leadTimeSeconds?: number;
  reason?: string;
}

export interface DistributionOverrideDto {
  actor: string;
  role: string;
  reason: string;
}

export interface PreDistributionCheckResult {
  bondId: number;
  periodIndex: number;
  scheduledAt: string;
  withinAlertWindow: boolean;
  sufficient: boolean;
  status: DistributionReadinessStatus;
  requiredAmount: string;
  availableReserves: string;
  shortfall: string;
  coverageBps: number;
  checkAttempts: number;
  lastCheckedAt: string;
  alert: LiabilityReserveAlertRecord | null;
  override?: {
    approvedBy: string;
    role: string;
    approvedAt: string;
    reason: string;
  };
}

export interface BatchDistributionScanSummary {
  evaluated: number;
  sufficient: number;
  alerted: number;
  outsideWindow: number;
  errors: Array<{ bondId: number; periodIndex: number; error: string }>;
  results: PreDistributionCheckResult[];
}

const DEFAULT_LEAD_TIME_SECONDS = 86_400; // 24 hours before scheduled distribution
const AUTHORIZED_OVERRIDE_ROLES = ['admin', 'settlement_admin', 'risk_officer'];

@Injectable()
export class PreDistributionReserveAlertService {
  private readonly logger = new Logger(PreDistributionReserveAlertService.name);
  private readonly readiness = new Map<string, PreDistributionCheckResult>();

  constructor(
    private readonly alertService: LiabilityReserveAlertService,
    @Optional() private readonly notificationsService?: NotificationsService,
    @Optional() private readonly redis?: RedisService,
  ) {}

  private keyFor(bondId: number, periodIndex: number): string {
    return `${bondId}:${periodIndex}`;
  }

  private redisKeyFor(bondId: number, periodIndex: number): string {
    return `dist:reserve:readiness:${bondId}:${periodIndex}`;
  }

  private parseScheduledAt(value: string | number): { iso: string; epochMs: number } {
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0) {
        throw new BadRequestException('scheduledAt must be a positive timestamp');
      }
      // Accept unix seconds or milliseconds transparently.
      const epochMs = value < 1e12 ? value * 1000 : value;
      return { iso: new Date(epochMs).toISOString(), epochMs };
    }
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) {
      throw new BadRequestException('scheduledAt must be a valid ISO timestamp or unix epoch');
    }
    return { iso: new Date(parsed).toISOString(), epochMs: parsed };
  }

  private resolveRequiredAmount(input: bigint | BondLiabilityBreakdown): bigint {
    const amount =
      typeof input === 'bigint'
        ? input
        : (input.totalLiability ?? this.alertService.calculateTotalLiabilities(input));
    if (amount < 0n) {
      throw new BadRequestException('requiredAmount must be non-negative');
    }
    return amount;
  }

  private resolveAvailableReserves(input: bigint | ReserveFundingBreakdown): bigint {
    const reserves =
      typeof input === 'bigint'
        ? input
        : (input.totalReserves ?? this.alertService.calculateTotalReserves(input));
    if (reserves < 0n) {
      throw new BadRequestException('availableReserves must be non-negative');
    }
    return reserves;
  }

  /**
   * Evaluates reserve sufficiency ahead of a scheduled coupon or principal distribution.
   *
   * - Normal path: evaluates funding against required distribution obligations,
   *   raises/updates an alert on deficit, and auto-resolves on replenishment.
   * - Failure path: rejects invalid identifiers, timestamps, or negative amounts.
   * - Retry path: preserves idempotency per (bondId, periodIndex) and increments
   *   checkAttempts without duplicating active alerts unless severity escalates.
   */
  async evaluateScheduledDistribution(
    input: ScheduledDistributionCheckInput,
    nowMs = Date.now(),
  ): Promise<PreDistributionCheckResult> {
    if (!Number.isInteger(input.bondId) || input.bondId <= 0) {
      throw new BadRequestException('bondId must be a positive integer');
    }
    if (!Number.isInteger(input.periodIndex) || input.periodIndex < 0) {
      throw new BadRequestException('periodIndex must be a non-negative integer');
    }

    const leadTimeSeconds = input.leadTimeSeconds ?? DEFAULT_LEAD_TIME_SECONDS;
    if (!Number.isFinite(leadTimeSeconds) || leadTimeSeconds < 0) {
      throw new BadRequestException('leadTimeSeconds must be a non-negative finite number');
    }

    const { iso: scheduledIso, epochMs: scheduledMs } = this.parseScheduledAt(input.scheduledAt);
    const requiredAmount = this.resolveRequiredAmount(input.requiredAmount);
    const availableReserves = this.resolveAvailableReserves(input.availableReserves);

    const key = this.keyFor(input.bondId, input.periodIndex);
    const previous = await this.getReadiness(input.bondId, input.periodIndex);
    const checkAttempts = (previous?.checkAttempts ?? 0) + 1;
    const lastCheckedAt = new Date(nowMs).toISOString();

    const windowStartMs = scheduledMs - leadTimeSeconds * 1000;
    const withinAlertWindow = nowMs >= windowStartMs;

    const shortfall = requiredAmount > availableReserves ? requiredAmount - availableReserves : 0n;
    const coverageBps =
      requiredAmount === 0n
        ? 10_000
        : Number((availableReserves * 10_000n > requiredAmount * 10_000n ? requiredAmount * 10_000n : availableReserves * 10_000n) / requiredAmount);
    const sufficient = shortfall === 0n;

    if (!withinAlertWindow && !sufficient) {
      // Outside lead window: surface sufficiency metrics without prematurely alarming,
      // while preserving any pre-existing state.
      const deferred: PreDistributionCheckResult = {
        bondId: input.bondId,
        periodIndex: input.periodIndex,
        scheduledAt: scheduledIso,
        withinAlertWindow: false,
        sufficient: false,
        status: previous?.status ?? 'ALERT_WARNING',
        requiredAmount: requiredAmount.toString(),
        availableReserves: availableReserves.toString(),
        shortfall: shortfall.toString(),
        coverageBps,
        checkAttempts,
        lastCheckedAt,
        alert: previous?.alert ?? null,
        override: previous?.override,
      };
      await this.persistReadiness(key, deferred);
      return deferred;
    }

    const reason =
      input.reason ??
      `Pre-distribution reserve check for bond ${input.bondId} period ${input.periodIndex} (scheduled ${scheduledIso})`;

    const alert = await this.alertService.evaluateFunding(
      input.bondId,
      requiredAmount,
      availableReserves,
      reason,
    );

    let status: DistributionReadinessStatus;
    let override = previous?.override;
    if (sufficient) {
      status = 'READY';
      override = undefined;
    } else if (override && alert && alert.severity !== 'EMERGENCY_INSOLVENCY') {
      status = 'OVERRIDE_APPROVED';
    } else {
      override = undefined;
      status = this.classifyReadinessStatus(alert?.severity);
    }

    const result: PreDistributionCheckResult = {
      bondId: input.bondId,
      periodIndex: input.periodIndex,
      scheduledAt: scheduledIso,
      withinAlertWindow,
      sufficient,
      status,
      requiredAmount: requiredAmount.toString(),
      availableReserves: availableReserves.toString(),
      shortfall: shortfall.toString(),
      coverageBps,
      checkAttempts,
      lastCheckedAt,
      alert,
      ...(override ? { override } : {}),
    };

    await this.persistReadiness(key, result);
    this.notifyPreDistributionRisk(result);
    return result;
  }

  /**
   * Scans a batch of upcoming scheduled distributions, isolating invalid entries
   * so one malformed bond schedule does not prevent alerts for other bonds.
   */
  async scanUpcomingDistributions(
    schedules: ScheduledDistributionCheckInput[],
    nowMs = Date.now(),
  ): Promise<BatchDistributionScanSummary> {
    const summary: BatchDistributionScanSummary = {
      evaluated: 0,
      sufficient: 0,
      alerted: 0,
      outsideWindow: 0,
      errors: [],
      results: [],
    };

    for (const schedule of schedules) {
      try {
        const result = await this.evaluateScheduledDistribution(schedule, nowMs);
        summary.evaluated += 1;
        summary.results.push(result);
        if (!result.withinAlertWindow && !result.sufficient) {
          summary.outsideWindow += 1;
        } else if (result.sufficient) {
          summary.sufficient += 1;
        } else {
          summary.alerted += 1;
        }
      } catch (err) {
        summary.errors.push({
          bondId: schedule.bondId,
          periodIndex: schedule.periodIndex,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return summary;
  }

  /**
   * Pre-flight distribution gate: verifies reserves are sufficient (or an
   * authorized operator override is active) before a distribution executes.
   */
  async assertDistributionReady(
    bondId: number,
    periodIndex: number,
  ): Promise<PreDistributionCheckResult> {
    const state = await this.getReadiness(bondId, periodIndex);
    if (!state) {
      throw new NotFoundException({
        code: 'PRE_DISTRIBUTION_CHECK_REQUIRED',
        message: `No pre-distribution reserve sufficiency check found for bond ${bondId} period ${periodIndex}`,
        bondId,
        periodIndex,
      });
    }

    if (state.status === 'READY' || state.status === 'OVERRIDE_APPROVED') {
      return state;
    }

    throw new ConflictException({
      code: 'RESERVE_INSUFFICIENT_FOR_DISTRIBUTION',
      message: `Scheduled distribution blocked for bond ${bondId} period ${periodIndex}: shortfall=${state.shortfall}, coverage=${state.coverageBps}bps`,
      bondId,
      periodIndex,
      shortfall: state.shortfall,
      coverageBps: state.coverageBps,
      alertId: state.alert?.alertId ?? null,
    });
  }

  /**
   * Authorization path: allows an authorized risk or settlement officer to
   * approve a temporary distribution override once the underlying alert has been
   * acknowledged. Emergency insolvency alerts cannot be overridden.
   */
  async approveDeficitOverride(
    bondId: number,
    periodIndex: number,
    dto: DistributionOverrideDto,
  ): Promise<PreDistributionCheckResult> {
    if (!dto.role || !AUTHORIZED_OVERRIDE_ROLES.includes(dto.role.toLowerCase())) {
      throw new ForbiddenException(
        `Actor role '${dto.role}' is not authorized to approve distribution overrides`,
      );
    }
    if (!dto.actor?.trim() || !dto.reason?.trim()) {
      throw new BadRequestException('actor and reason are required to approve an override');
    }

    const state = await this.getReadiness(bondId, periodIndex);
    if (!state) {
      throw new NotFoundException(
        `No pre-distribution check found for bond ${bondId} period ${periodIndex}`,
      );
    }
    if (state.sufficient) {
      throw new BadRequestException('Cannot approve deficit override when reserves are sufficient');
    }
    if (!state.alert) {
      throw new ConflictException('No active reserve alert found for override');
    }
    if (state.alert.severity === 'EMERGENCY_INSOLVENCY') {
      throw new ForbiddenException(
        'Cannot override distribution during EMERGENCY_INSOLVENCY reserve deficit',
      );
    }

    const latestAlert = await this.alertService.getAlert(state.alert.alertId);
    if (latestAlert.status !== 'ACKNOWLEDGED') {
      throw new BadRequestException(
        'Underlying reserve alert must be ACKNOWLEDGED before approving distribution override',
      );
    }

    const updated: PreDistributionCheckResult = {
      ...state,
      alert: latestAlert,
      status: 'OVERRIDE_APPROVED',
      override: {
        approvedBy: dto.actor,
        role: dto.role,
        approvedAt: new Date().toISOString(),
        reason: dto.reason,
      },
    };
    await this.persistReadiness(this.keyFor(bondId, periodIndex), updated);
    return updated;
  }

  /**
   * Rollback path: revokes a previously approved distribution override so the
   * distribution gate blocks again until reserves are replenished.
   */
  async revokeDeficitOverride(
    bondId: number,
    periodIndex: number,
    actor: { actor: string; role: string },
  ): Promise<PreDistributionCheckResult> {
    if (!actor.role || !AUTHORIZED_OVERRIDE_ROLES.includes(actor.role.toLowerCase())) {
      throw new ForbiddenException(
        `Actor role '${actor.role}' is not authorized to revoke distribution overrides`,
      );
    }
    const state = await this.getReadiness(bondId, periodIndex);
    if (!state) {
      throw new NotFoundException(
        `No pre-distribution check found for bond ${bondId} period ${periodIndex}`,
      );
    }
    const updated: PreDistributionCheckResult = {
      ...state,
      status: state.sufficient ? 'READY' : this.classifyReadinessStatus(state.alert?.severity),
      override: undefined,
    };
    await this.persistReadiness(this.keyFor(bondId, periodIndex), updated);
    return updated;
  }

  async getReadiness(
    bondId: number,
    periodIndex: number,
  ): Promise<PreDistributionCheckResult | null> {
    const key = this.keyFor(bondId, periodIndex);
    if (this.redis) {
      try {
        const raw = await this.redis.get(this.redisKeyFor(bondId, periodIndex));
        if (raw) {
          const parsed = JSON.parse(raw) as PreDistributionCheckResult;
          this.readiness.set(key, parsed);
          return parsed;
        }
      } catch (err) {
        this.logger.warn(`Failed to load pre-distribution readiness from Redis: ${err}`);
      }
    }
    return this.readiness.get(key) ?? null;
  }

  private classifyReadinessStatus(severity?: AlertSeverity): DistributionReadinessStatus {
    if (severity === 'CRITICAL_DEFICIT' || severity === 'EMERGENCY_INSOLVENCY') {
      return 'BLOCKED_DEFICIT';
    }
    if (severity === 'WARNING') {
      return 'ALERT_WARNING';
    }
    return 'READY';
  }

  private async persistReadiness(key: string, result: PreDistributionCheckResult): Promise<void> {
    this.readiness.set(key, result);
    if (this.redis) {
      try {
        await this.redis.set(
          this.redisKeyFor(result.bondId, result.periodIndex),
          JSON.stringify(result),
          { EX: 86_400 * 30 },
        );
      } catch (err) {
        this.logger.warn(`Failed to persist pre-distribution readiness to Redis: ${err}`);
      }
    }
  }

  private notifyPreDistributionRisk(result: PreDistributionCheckResult): void {
    if (!this.notificationsService || result.sufficient || !result.alert) return;
    try {
      this.notificationsService.createNotification({
        userId: 'admin',
        type: 'RECOVERY_INTERRUPTED',
        message: `[PRE-DISTRIBUTION:${result.alert.severity}] Bond ${result.bondId} period ${result.periodIndex} scheduled ${result.scheduledAt} has shortfall=${result.shortfall} (${(result.coverageBps / 100).toFixed(2)}% coverage)`,
        eventId: `pre-dist-alert-${result.bondId}-${result.periodIndex}-${result.alert.alertId}-${result.checkAttempts}`,
      });
    } catch (err) {
      this.logger.error(`Failed to send pre-distribution alert notification: ${err}`);
    }
  }
}
