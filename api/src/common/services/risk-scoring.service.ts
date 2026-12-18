import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { StrKey } from '@stellar/stellar-sdk';
import { createHash, randomUUID } from 'crypto';
import { stableStringify } from '../../audit/audit.canonical';
import { I128_MAX } from '../utils/bigint.util';

export interface RiskFactor {
  name: string;
  weight: number;
  value: number;
  explanation: string;
  /** Additive points contributed by this factor toward the 0-100 overall score. */
  weightedContribution?: number;
  /** Percentage share of total raw risk points attributable to this factor. */
  contributionSharePercent?: number;
}

export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type RiskDecision = 'ALLOW' | 'STEP_UP' | 'REVIEW' | 'BLOCK';

export interface RiskScore {
  overallScore: number; // 0-100
  riskLevel: RiskLevel;
  factors: RiskFactor[];
  timestamp: number;
  recommendations: string[];
  /** Stable identifier for correlation, idempotency, and manual review tracking. */
  assessmentId?: string;
  /** Policy version active when this score was computed. */
  policyVersion?: number;
  /** Recommended enforcement decision derived from riskLevel. */
  decision?: RiskDecision;
  /** Concise deterministic human summary of the highest contributing factors. */
  explanationSummary?: string;
  /** SHA-256 digest over canonical score inputs and factor breakdown for auditability. */
  explanationDigest?: string;
  /** Counterfactual guidance showing which factor mitigations lower the risk tier. */
  counterfactuals?: string[];
  /** True when returned from idempotent retry cache without re-scoring. */
  replayed?: boolean;
}

export interface RiskActionContext {
  amount?: bigint;
  historicalAverage?: bigint;
  timeOfDay?: number;
  accountAgeMs?: number;
  recentTransactionCount?: number;
  isOffHours?: boolean;
  isWeekend?: boolean;
  isNewAccount?: boolean;
  isRapidSequence?: boolean;
  /** Optional Stellar G-account or Soroban C-contract address validated via SEP-23 StrKey. */
  stellarAddress?: string;
}

export interface RiskEvaluationRequest {
  evaluationId?: string;
  actionType: string;
  userId: string;
  context: RiskActionContext;
}

export interface RiskScoringActor {
  id: string;
  role?: string;
  permissions?: readonly string[];
}

export interface RiskScoringPolicy {
  version: number;
  thresholds: {
    medium: number;
    high: number;
    critical: number;
  };
  maxPoints: {
    amountAnomaly: number;
    temporalAnomaly: number;
    accountMaturity: number;
    activityFrequency: number;
    actionTypeSeverity: number;
    invalidStellarAddress: number;
  };
}

export interface RiskReviewDecision {
  assessmentId: string;
  decision: 'APPROVED' | 'REJECTED' | 'ESCALATED';
  actorId: string;
  reason: string;
  decidedAt: string;
}

interface IdempotencyEntry {
  digest: string;
  score: RiskScore;
}

const DEFAULT_POLICY: Readonly<RiskScoringPolicy> = Object.freeze({
  version: 1,
  thresholds: Object.freeze({
    medium: 25,
    high: 50,
    critical: 75,
  }),
  maxPoints: Object.freeze({
    amountAnomaly: 25,
    temporalAnomaly: 10,
    accountMaturity: 20,
    activityFrequency: 25,
    actionTypeSeverity: 35,
    invalidStellarAddress: 25,
  }),
});

const ACTION_SEVERITY_VALUE_MAP: Readonly<Record<string, number>> = Object.freeze({
  permission_escalation: 100,
  emergency_disable: 86,
  role_assignment: 72,
  bulk_operation: 72,
  transfer_large: 58,
  account_recovery: 58,
  config_update: 43,
  export_data: 29,
  default: 15,
});

const ADMIN_ROLES = new Set(['maintainer', 'admin']);
const HISTORY_AUDITOR_ROLES = new Set(['maintainer', 'admin', 'settlement_manager']);

const MAX_TRACKED_USERS = 5000;
const MAX_HISTORY_PER_USER = 200;
const MAX_IDEMPOTENCY_ENTRIES = 512;
const MAX_POLICY_SNAPSHOTS = 20;
const MAX_REVIEW_DECISIONS = 500;
const RATIO_CAP_BPS = 40_000n; // 4.00x in basis points (10_000 bps = 1.00x)

/**
 * Explainable risk scoring for suspicious high-impact actions (#428, #736).
 *
 * Complexity guarantees:
 * - `scoreAction` / `evaluateAction`: O(1) time (fixed factor set F <= 6), O(1) space.
 * - `getRiskMetrics`: O(1) time & O(1) space via incremental running counters.
 * - `updatePolicy` / `rollbackPolicy`: O(1) time with bounded snapshot history.
 * - All in-memory stores (user histogram, idempotency cache, policy snapshots,
 *   review decisions) are strictly bounded.
 */
@Injectable()
export class RiskScoringService {
  private readonly logger = new Logger(RiskScoringService.name);
  private readonly riskHistogram = new Map<string, RiskScore[]>();
  private readonly idempotencyCache = new Map<string, IdempotencyEntry>();
  private readonly policySnapshots: RiskScoringPolicy[] = [];
  private readonly reviewDecisions = new Map<string, RiskReviewDecision>();

  private policy: RiskScoringPolicy = this.clonePolicy(DEFAULT_POLICY);

  // Incremental O(1) metrics counters
  private totalScored = 0;
  private criticalCount = 0;
  private highCount = 0;
  private scoreSum = 0;

  /**
   * Score a high-impact action based on context and patterns.
   * Preserves existing signature and enriches output with explainable factor shares,
   * counterfactual guidance, and tamper-evident SHA-256 explanation digest.
   */
  scoreAction(
    actionType: string,
    userId: string,
    context: RiskActionContext,
  ): RiskScore {
    return this.computeAndRecordScore(actionType, userId, context ?? {}, randomUUID());
  }

  /**
   * Strict, idempotent risk evaluation entry point covering normal, failure, and
   * retry paths (#736). Rejects malformed inputs before mutating metrics or history.
   */
  evaluateAction(request: RiskEvaluationRequest): RiskScore {
    this.validateEvaluationRequest(request);

    const assessmentId = request.evaluationId?.trim() || randomUUID();
    const digest = this.computeRequestDigest(request);

    if (request.evaluationId) {
      const existing = this.idempotencyCache.get(assessmentId);
      if (existing) {
        if (existing.digest !== digest) {
          throw new ConflictException(
            `Risk evaluationId "${assessmentId}" was already used with different inputs`,
          );
        }
        return this.cloneRiskScore({ ...existing.score, replayed: true });
      }
    }

    const score = this.computeAndRecordScore(
      request.actionType.trim(),
      request.userId.trim(),
      request.context,
      assessmentId,
    );

    if (request.evaluationId) {
      this.storeIdempotency(assessmentId, digest, score);
    }

    return score;
  }

  /**
   * Authorized read of a user's risk history.
   * Allows self-access or privileged auditor roles (maintainer, admin, settlement_manager).
   */
  getAuthorizedUserRiskHistory(
    targetUserId: string,
    actor: RiskScoringActor,
    limit: number = 100,
  ): RiskScore[] {
    if (!actor || typeof actor.id !== 'string' || actor.id.trim().length === 0) {
      throw new ForbiddenException('Authenticated actor identity is required to inspect risk history');
    }
    const isSelf = actor.id === targetUserId;
    const isAuditor =
      typeof actor.role === 'string' && HISTORY_AUDITOR_ROLES.has(actor.role.toLowerCase());

    if (!isSelf && !isAuditor) {
      throw new ForbiddenException(
        `Actor "${actor.id}" is not authorized to read risk history for user "${targetUserId}"`,
      );
    }
    return this.getUserRiskHistory(targetUserId, limit);
  }

  /**
   * Authorized policy update with monotonic threshold validation and rollback snapshot capture.
   */
  updatePolicy(
    patch: {
      thresholds?: Partial<RiskScoringPolicy['thresholds']>;
      maxPoints?: Partial<RiskScoringPolicy['maxPoints']>;
    },
    actor: RiskScoringActor,
    reason?: string,
  ): RiskScoringPolicy {
    this.assertAdminActor(actor, 'update risk scoring policy');

    const candidate: RiskScoringPolicy = {
      version: this.policy.version + 1,
      thresholds: {
        ...this.policy.thresholds,
        ...(patch.thresholds ?? {}),
      },
      maxPoints: {
        ...this.policy.maxPoints,
        ...(patch.maxPoints ?? {}),
      },
    };

    this.validatePolicy(candidate);

    if (this.policySnapshots.length >= MAX_POLICY_SNAPSHOTS) {
      this.policySnapshots.shift();
    }
    this.policySnapshots.push(this.clonePolicy(this.policy));
    this.policy = candidate;

    this.logger.log(
      `Risk scoring policy updated to v${candidate.version} by ${actor.id}${reason ? `: ${reason}` : ''}`,
    );
    return this.clonePolicy(this.policy);
  }

  /**
   * Roll back scoring policy to the immediately preceding verified snapshot in O(1).
   */
  rollbackPolicy(actor: RiskScoringActor, reason: string = 'Manual policy rollback'): RiskScoringPolicy {
    this.assertAdminActor(actor, 'rollback risk scoring policy');

    const previous = this.policySnapshots.pop();
    if (!previous) {
      throw new ConflictException('No previous risk scoring policy snapshot available for rollback');
    }

    this.policy = this.clonePolicy(previous);
    this.logger.warn(`Risk scoring policy rolled back to v${this.policy.version} by ${actor.id}: ${reason}`);
    return this.clonePolicy(this.policy);
  }

  /**
   * Reset scoring policy to factory defaults (saves current policy as rollback snapshot).
   */
  resetPolicyToDefaults(actor: RiskScoringActor, reason: string = 'Reset to default baseline'): RiskScoringPolicy {
    this.assertAdminActor(actor, 'reset risk scoring policy');

    if (this.policySnapshots.length >= MAX_POLICY_SNAPSHOTS) {
      this.policySnapshots.shift();
    }
    this.policySnapshots.push(this.clonePolicy(this.policy));
    this.policy = {
      ...this.clonePolicy(DEFAULT_POLICY),
      version: this.policy.version + 1,
    };

    this.logger.warn(`Risk scoring policy reset to defaults (v${this.policy.version}) by ${actor.id}: ${reason}`);
    return this.clonePolicy(this.policy);
  }

  /**
   * Record an authorized manual review decision for a scored high-impact action.
   */
  recordReviewDecision(
    assessmentId: string,
    decision: RiskReviewDecision['decision'],
    actor: RiskScoringActor,
    reason: string,
  ): RiskReviewDecision {
    this.assertAdminActor(actor, 'record manual risk review decision');

    if (typeof assessmentId !== 'string' || assessmentId.trim().length === 0) {
      throw new BadRequestException('assessmentId must be a non-empty string');
    }
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new BadRequestException('Review decision reason must be non-empty');
    }

    const record: RiskReviewDecision = {
      assessmentId: assessmentId.trim(),
      decision,
      actorId: actor.id,
      reason: reason.trim(),
      decidedAt: new Date().toISOString(),
    };

    if (this.reviewDecisions.size >= MAX_REVIEW_DECISIONS && !this.reviewDecisions.has(record.assessmentId)) {
      const oldest = this.reviewDecisions.keys().next().value;
      if (oldest !== undefined) this.reviewDecisions.delete(oldest);
    }
    this.reviewDecisions.set(record.assessmentId, record);
    return { ...record };
  }

  getReviewDecision(assessmentId: string): RiskReviewDecision | null {
    const existing = this.reviewDecisions.get(assessmentId);
    return existing ? { ...existing } : null;
  }

  getActivePolicy(): RiskScoringPolicy {
    return this.clonePolicy(this.policy);
  }

  /**
   * Get risk score history for a user.
   */
  getUserRiskHistory(userId: string, limit: number = 100): RiskScore[] {
    const history = this.riskHistogram.get(userId) ?? [];
    const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : 100;
    return history.slice(Math.max(0, history.length - safeLimit)).map((s) => this.cloneRiskScore(s));
  }

  /**
   * Get aggregated risk metrics in O(1) time and O(1) space.
   */
  getRiskMetrics(): {
    totalScored: number;
    criticalCount: number;
    highCount: number;
    averageScore: number;
  } {
    return {
      totalScored: this.totalScored,
      criticalCount: this.criticalCount,
      highCount: this.highCount,
      averageScore: this.totalScored > 0 ? Math.round(this.scoreSum / this.totalScored) : 0,
    };
  }

  private computeAndRecordScore(
    actionType: string,
    userId: string,
    context: RiskActionContext,
    assessmentId: string,
  ): RiskScore {
    const factors: RiskFactor[] = [];
    const maxPts = this.policy.maxPoints;

    // Factor 1: Amount anomaly using exact fixed-point BigInt basis-point arithmetic
    // so Soroban i128 amounts never suffer floating-point precision loss.
    if (
      typeof context.amount === 'bigint' &&
      typeof context.historicalAverage === 'bigint' &&
      context.amount >= 0n &&
      context.historicalAverage > 0n
    ) {
      const rawRatioBps = (context.amount * 10_000n) / context.historicalAverage;
      const cappedRatioBps = rawRatioBps >= RATIO_CAP_BPS ? RATIO_CAP_BPS : rawRatioBps;
      const ratio = Number(cappedRatioBps) / 10_000;
      // Ratios <= 1.0x are normal; scale linearly from 1.0x (0) to 4.0x (100)
      const normalizedValue = ratio <= 1 ? 0 : Math.min(100, Math.round(((ratio - 1) / 3) * 100));
      const weightedContribution = Math.round((normalizedValue * maxPts.amountAnomaly) / 100);
      const displayRatio = rawRatioBps >= RATIO_CAP_BPS ? '>=4.00x' : `${ratio.toFixed(2)}x`;

      factors.push({
        name: 'amount_anomaly',
        weight: maxPts.amountAnomaly / 100,
        value: normalizedValue,
        weightedContribution,
        explanation:
          normalizedValue === 0
            ? `Transaction amount ${displayRatio} is within historical baseline (0/${maxPts.amountAnomaly} pts)`
            : `Transaction amount ${displayRatio} historical average (+${weightedContribution}/${maxPts.amountAnomaly} pts)`,
      });
    }

    // Factor 2: Temporal anomaly (combines off-hours and weekend clearly without overwriting)
    let temporalValue = 0;
    const temporalNotes: string[] = [];
    if (context.isOffHours) {
      temporalValue += 40;
      temporalNotes.push('off-hours');
    }
    if (context.isWeekend) {
      temporalValue += 40;
      temporalNotes.push('weekend');
    }
    const temporalContribution = Math.round((temporalValue * maxPts.temporalAnomaly) / 100);
    factors.push({
      name: 'temporal_anomaly',
      weight: maxPts.temporalAnomaly / 100,
      value: temporalValue,
      weightedContribution: temporalContribution,
      explanation:
        temporalNotes.length === 0
          ? 'Normal business hours (0 pts)'
          : `Unusual timing: ${temporalNotes.join(' and ')} activity (+${temporalContribution}/${maxPts.temporalAnomaly} pts)`,
    });

    // Factor 3: Account maturity
    let accountValue = 0;
    let accountExplanation = 'Established account (0 pts)';
    if (context.isNewAccount) {
      accountValue = 100;
      accountExplanation = `New account (< 30 days) (+${maxPts.accountMaturity}/${maxPts.accountMaturity} pts)`;
    } else if (
      typeof context.accountAgeMs === 'number' &&
      Number.isFinite(context.accountAgeMs) &&
      context.accountAgeMs >= 0 &&
      context.accountAgeMs < 90 * 24 * 60 * 60 * 1000
    ) {
      accountValue = 50;
      const pts = Math.round((accountValue * maxPts.accountMaturity) / 100);
      accountExplanation = `Relatively new account (< 90 days) (+${pts}/${maxPts.accountMaturity} pts)`;
    }
    const accountContribution = Math.round((accountValue * maxPts.accountMaturity) / 100);
    factors.push({
      name: 'account_maturity',
      weight: maxPts.accountMaturity / 100,
      value: accountValue,
      weightedContribution: accountContribution,
      explanation: accountExplanation,
    });

    // Factor 4: Activity frequency
    let frequencyValue = 0;
    let frequencyExplanation = 'Normal transaction frequency (0 pts)';
    if (context.isRapidSequence) {
      frequencyValue = 100;
      frequencyExplanation = `Rapid sequence of operations (> 5 in 1 hour) (+${maxPts.activityFrequency}/${maxPts.activityFrequency} pts)`;
    } else if (
      typeof context.recentTransactionCount === 'number' &&
      Number.isFinite(context.recentTransactionCount) &&
      context.recentTransactionCount > 20
    ) {
      frequencyValue = 60;
      const pts = Math.round((frequencyValue * maxPts.activityFrequency) / 100);
      frequencyExplanation = `High recent activity (${context.recentTransactionCount} transactions in 24h) (+${pts}/${maxPts.activityFrequency} pts)`;
    }
    const frequencyContribution = Math.round((frequencyValue * maxPts.activityFrequency) / 100);
    factors.push({
      name: 'activity_frequency',
      weight: maxPts.activityFrequency / 100,
      value: frequencyValue,
      weightedContribution: frequencyContribution,
      explanation: frequencyExplanation,
    });

    // Factor 5: Action type severity
    const actionSeverityValue = ACTION_SEVERITY_VALUE_MAP[actionType] ?? ACTION_SEVERITY_VALUE_MAP.default;
    const actionContribution = Math.round((actionSeverityValue * maxPts.actionTypeSeverity) / 100);
    factors.push({
      name: 'action_type_severity',
      weight: maxPts.actionTypeSeverity / 100,
      value: actionSeverityValue,
      weightedContribution: actionContribution,
      explanation: `Action type "${actionType}" base severity (+${actionContribution}/${maxPts.actionTypeSeverity} pts)`,
    });

    // Optional Factor 6: Stellar/Soroban StrKey integrity check (SEP-23: G, C, M addresses)
    if (context.stellarAddress !== undefined) {
      const validStrKey =
        typeof context.stellarAddress === 'string' &&
        (StrKey.isValidEd25519PublicKey(context.stellarAddress) ||
          StrKey.isValidContract(context.stellarAddress) ||
          StrKey.isValidMed25519PublicKey(context.stellarAddress));
      const addrValue = validStrKey ? 0 : 100;
      const addrContribution = validStrKey ? 0 : maxPts.invalidStellarAddress;
      factors.push({
        name: 'stellar_address_integrity',
        weight: maxPts.invalidStellarAddress / 100,
        value: addrValue,
        weightedContribution: addrContribution,
        explanation: validStrKey
          ? 'Valid Stellar/Soroban StrKey address (0 pts)'
          : `Malformed Stellar/Soroban StrKey address (+${addrContribution}/${maxPts.invalidStellarAddress} pts)`,
      });
    }

    // Compute additive score (capped at 100) and per-factor share percentages
    const rawTotal = factors.reduce((sum, f) => sum + (f.weightedContribution ?? 0), 0);
    for (const factor of factors) {
      const contrib = factor.weightedContribution ?? 0;
      factor.contributionSharePercent =
        rawTotal > 0 ? Math.round((contrib / rawTotal) * 1000) / 10 : 0;
    }

    const overallScore = Math.min(100, Math.max(0, rawTotal));
    const riskLevel = this.getRiskLevel(overallScore);
    const decision = this.getDecision(riskLevel);
    const recommendations = this.getRecommendations(riskLevel, factors);
    const counterfactuals = this.buildCounterfactuals(overallScore, riskLevel, factors);
    const explanationSummary = this.buildExplanationSummary(overallScore, riskLevel, decision, factors);
    const explanationDigest = createHash('sha256')
      .update(
        stableStringify({
          policyVersion: this.policy.version,
          actionType,
          userId,
          overallScore,
          riskLevel,
          decision,
          factors: factors.map((f) => ({
            name: f.name,
            value: f.value,
            weightedContribution: f.weightedContribution,
          })),
        }),
      )
      .digest('hex');

    const riskScore: RiskScore = {
      overallScore,
      riskLevel,
      factors,
      timestamp: Date.now(),
      recommendations,
      assessmentId,
      policyVersion: this.policy.version,
      decision,
      explanationSummary,
      explanationDigest,
      counterfactuals,
      replayed: false,
    };

    this.recordScoreHistory(userId, riskScore);
    this.totalScored++;
    this.scoreSum += overallScore;
    if (riskLevel === 'CRITICAL') this.criticalCount++;
    if (riskLevel === 'HIGH') this.highCount++;

    if (riskLevel === 'CRITICAL' || riskLevel === 'HIGH') {
      this.logger.warn(
        `High-risk action detected: ${actionType} by ${userId} (score: ${overallScore}, level: ${riskLevel}, decision: ${decision})`,
      );
    }

    return riskScore;
  }

  private getRiskLevel(score: number): RiskLevel {
    if (score >= this.policy.thresholds.critical) return 'CRITICAL';
    if (score >= this.policy.thresholds.high) return 'HIGH';
    if (score >= this.policy.thresholds.medium) return 'MEDIUM';
    return 'LOW';
  }

  private getDecision(level: RiskLevel): RiskDecision {
    switch (level) {
      case 'CRITICAL':
        return 'BLOCK';
      case 'HIGH':
        return 'REVIEW';
      case 'MEDIUM':
        return 'STEP_UP';
      case 'LOW':
        return 'ALLOW';
    }
  }

  private getRecommendations(riskLevel: RiskLevel, factors: RiskFactor[]): string[] {
    const recommendations: string[] = [];

    if (riskLevel === 'CRITICAL') {
      recommendations.push('Immediate review required before execution');
      recommendations.push('Require additional authentication (2FA / hardware key)');
      recommendations.push('Flag for manual approval by administrator');
    } else if (riskLevel === 'HIGH') {
      recommendations.push('Additional verification recommended');
      recommendations.push('Monitor transaction for unusual patterns');
    }

    const highRiskFactors = factors.filter((f) => (f.weightedContribution ?? 0) >= 15);
    if (highRiskFactors.length > 0) {
      recommendations.push(`Address high-risk factors: ${highRiskFactors.map((f) => f.name).join(', ')}`);
    }

    if (riskLevel === 'LOW' || riskLevel === 'MEDIUM') {
      recommendations.push('Proceed with standard verification');
    }

    return recommendations;
  }

  private buildCounterfactuals(
    overallScore: number,
    riskLevel: RiskLevel,
    factors: RiskFactor[],
  ): string[] {
    if (riskLevel === 'LOW') return [];

    const nextLowerThreshold =
      riskLevel === 'CRITICAL'
        ? this.policy.thresholds.critical
        : riskLevel === 'HIGH'
          ? this.policy.thresholds.high
          : this.policy.thresholds.medium;

    const sortedDrivers = [...factors]
      .filter((f) => (f.weightedContribution ?? 0) > 0)
      .sort((a, b) => (b.weightedContribution ?? 0) - (a.weightedContribution ?? 0));

    const counterfactuals: string[] = [];
    for (const driver of sortedDrivers.slice(0, 3)) {
      const contrib = driver.weightedContribution ?? 0;
      const reducedScore = Math.max(0, overallScore - contrib);
      const reducedLevel = this.getRiskLevel(reducedScore);
      if (reducedScore < nextLowerThreshold) {
        counterfactuals.push(
          `Mitigating "${driver.name}" (-${contrib} pts) lowers score from ${overallScore} to ${reducedScore} (${reducedLevel})`,
        );
      }
    }

    if (counterfactuals.length === 0 && sortedDrivers.length > 0) {
      const top = sortedDrivers[0];
      const needed = overallScore - nextLowerThreshold + 1;
      counterfactuals.push(
        `Requires reducing risk by at least ${needed} pts across top drivers (starting with "${top.name}")`,
      );
    }

    return counterfactuals;
  }

  private buildExplanationSummary(
    overallScore: number,
    riskLevel: RiskLevel,
    decision: RiskDecision,
    factors: RiskFactor[],
  ): string {
    const topDrivers = [...factors]
      .filter((f) => (f.weightedContribution ?? 0) > 0)
      .sort((a, b) => (b.weightedContribution ?? 0) - (a.weightedContribution ?? 0))
      .slice(0, 3)
      .map((f) => `${f.name} (+${f.weightedContribution} pts, ${f.contributionSharePercent}%)`);

    if (topDrivers.length === 0) {
      return `Score ${overallScore}/100 (${riskLevel} -> ${decision}); no elevated risk drivers.`;
    }
    return `Score ${overallScore}/100 (${riskLevel} -> ${decision}); top drivers: ${topDrivers.join(', ')}.`;
  }

  private validateEvaluationRequest(request: RiskEvaluationRequest): void {
    if (!request || typeof request !== 'object') {
      throw new BadRequestException('Risk evaluation request is required');
    }
    if (typeof request.actionType !== 'string' || request.actionType.trim().length === 0) {
      throw new BadRequestException('actionType must be a non-empty string');
    }
    if (typeof request.userId !== 'string' || request.userId.trim().length === 0) {
      throw new BadRequestException('userId must be a non-empty string');
    }
    const ctx = request.context;
    if (!ctx || typeof ctx !== 'object') {
      throw new BadRequestException('context must be an object');
    }
    if (ctx.amount !== undefined) {
      if (typeof ctx.amount !== 'bigint' || ctx.amount < 0n || ctx.amount > I128_MAX) {
        throw new BadRequestException('context.amount must be a bigint within [0, I128_MAX]');
      }
    }
    if (ctx.historicalAverage !== undefined) {
      if (
        typeof ctx.historicalAverage !== 'bigint' ||
        ctx.historicalAverage < 0n ||
        ctx.historicalAverage > I128_MAX
      ) {
        throw new BadRequestException('context.historicalAverage must be a bigint within [0, I128_MAX]');
      }
    }
    if (ctx.accountAgeMs !== undefined && (!Number.isFinite(ctx.accountAgeMs) || ctx.accountAgeMs < 0)) {
      throw new BadRequestException('context.accountAgeMs must be a non-negative finite number');
    }
    if (
      ctx.recentTransactionCount !== undefined &&
      (!Number.isFinite(ctx.recentTransactionCount) || ctx.recentTransactionCount < 0)
    ) {
      throw new BadRequestException('context.recentTransactionCount must be a non-negative finite number');
    }
    if (ctx.timeOfDay !== undefined && (!Number.isFinite(ctx.timeOfDay) || ctx.timeOfDay < 0 || ctx.timeOfDay > 23)) {
      throw new BadRequestException('context.timeOfDay must be a finite number between 0 and 23');
    }
  }

  private validatePolicy(policy: RiskScoringPolicy): void {
    const { medium, high, critical } = policy.thresholds;
    if (
      ![medium, high, critical].every((v) => Number.isFinite(v)) ||
      !(medium > 0 && medium < high && high < critical && critical <= 100)
    ) {
      throw new BadRequestException(
        'Risk thresholds must be finite and strictly monotonic: 0 < medium < high < critical <= 100',
      );
    }

    for (const [name, pts] of Object.entries(policy.maxPoints)) {
      if (!Number.isFinite(pts) || pts < 0 || pts > 100) {
        throw new BadRequestException(`Policy maxPoints.${name} must be a finite number in [0, 100]`);
      }
    }
  }

  private assertAdminActor(actor: RiskScoringActor | undefined, action: string): void {
    if (!actor || typeof actor.id !== 'string' || actor.id.trim().length === 0) {
      throw new ForbiddenException(`Authenticated administrator identity is required to ${action}`);
    }
    const roleOk = typeof actor.role === 'string' && ADMIN_ROLES.has(actor.role.toLowerCase());
    if (!roleOk) {
      throw new ForbiddenException(`Actor "${actor.id}" is not authorized to ${action}`);
    }
  }

  private recordScoreHistory(userId: string, score: RiskScore): void {
    const existing = this.riskHistogram.get(userId);
    if (existing) {
      // Promote user to MRU tail in O(1)
      this.riskHistogram.delete(userId);
      if (existing.length >= MAX_HISTORY_PER_USER) {
        existing.shift();
      }
      existing.push(score);
      this.riskHistogram.set(userId, existing);
      return;
    }

    if (this.riskHistogram.size >= MAX_TRACKED_USERS) {
      const oldestUser = this.riskHistogram.keys().next().value;
      if (oldestUser !== undefined) this.riskHistogram.delete(oldestUser);
    }
    this.riskHistogram.set(userId, [score]);
  }

  private storeIdempotency(assessmentId: string, digest: string, score: RiskScore): void {
    if (this.idempotencyCache.size >= MAX_IDEMPOTENCY_ENTRIES && !this.idempotencyCache.has(assessmentId)) {
      const oldest = this.idempotencyCache.keys().next().value;
      if (oldest !== undefined) this.idempotencyCache.delete(oldest);
    }
    this.idempotencyCache.set(assessmentId, { digest, score: this.cloneRiskScore(score) });
  }

  private computeRequestDigest(request: RiskEvaluationRequest): string {
    const normalized = {
      policyVersion: this.policy.version,
      actionType: request.actionType.trim(),
      userId: request.userId.trim(),
      context: {
        ...request.context,
        amount: request.context.amount !== undefined ? request.context.amount.toString() : undefined,
        historicalAverage:
          request.context.historicalAverage !== undefined
            ? request.context.historicalAverage.toString()
            : undefined,
      },
    };
    return createHash('sha256').update(stableStringify(normalized)).digest('hex');
  }

  private clonePolicy(policy: RiskScoringPolicy): RiskScoringPolicy {
    return {
      version: policy.version,
      thresholds: { ...policy.thresholds },
      maxPoints: { ...policy.maxPoints },
    };
  }

  private cloneRiskScore(score: RiskScore): RiskScore {
    return {
      ...score,
      factors: score.factors.map((f) => ({ ...f })),
      recommendations: [...score.recommendations],
      counterfactuals: score.counterfactuals ? [...score.counterfactuals] : undefined,
    };
  }
}
