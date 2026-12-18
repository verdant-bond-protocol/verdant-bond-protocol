import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { stableStringify } from '../audit/audit.canonical';
import { PolicyService } from './policy.service';
import {
  PolicyConfiguration,
  PolicyEvaluationContext,
  PolicyEvaluationResult,
  PolicyViolation,
} from './policy.interface';

export interface PolicySimulationInput {
  proposedConfig: Partial<PolicyConfiguration>;
  userRole: string;
  records?: Array<PolicyEvaluationContext & { id?: string }>;
  /** Optional client idempotency key for deterministic retry caching. */
  simulationId?: string;
  /** Optional cap on returned affectedExamples (counts remain exact across all N records). */
  maxExamples?: number;
  /** Optional optimistic concurrency guard: must match live config SHA-256 hash. */
  expectedConfigHash?: string;
}

export interface AffectedRecordExample {
  recordId: string;
  previousOutcome: PolicyEvaluationResult;
  simulatedOutcome: PolicyEvaluationResult;
  changes: string[];
}

export interface PolicySimulationImpactSummary {
  newlyBlocked: number;
  newlyAllowed: number;
  violationSetChanged: number;
  truncatedExamples: boolean;
}

export interface PolicySimulationResult {
  isReadOnlyConfirmed: boolean;
  totalEvaluated: number;
  affectedCount: number;
  unaffectedCount: number;
  affectedExamples: AffectedRecordExample[];
  riskWarnings: string[];
  /** SHA-256 hash of live policy configuration at simulation time (optimistic concurrency token). */
  configHash: string;
  impactSummary: PolicySimulationImpactSummary;
}

interface CompiledPolicyConfig {
  minSubscriptionAmount?: bigint;
  maxSubscriptionAmount?: bigint;
  restrictedJurisdictions: ReadonlySet<string>;
}

interface CachedSimulationEntry {
  requestFingerprint: string;
  result: PolicySimulationResult;
}

const ALLOWED_SIMULATION_ROLES = new Set(['MAINTAINER', 'ADMIN']);
const JURISDICTION_CODE = /^[A-Za-z]{2,16}$/;
const MAX_SIMULATION_RECORDS = 50_000;
const MAX_SIMULATION_ID_LENGTH = 128;
const MAX_SIMULATION_CACHE_ENTRIES = 1_000;

@Injectable()
export class PolicySimulationService {
  private readonly logger = new Logger(PolicySimulationService.name);
  /** Bounded FIFO idempotency cache for retried simulations with explicit simulationId. */
  private readonly simulationCache = new Map<string, CachedSimulationEntry>();

  constructor(private readonly policyService: PolicyService) {}

  /**
   * Computes deterministic SHA-256 fingerprint of the current live policy configuration.
   * Time: O(K + J log J) where K = config keys, J = restricted jurisdictions.
   */
  getCurrentConfigHash(): string {
    return this.hashConfig(this.policyService.getPolicyConfiguration());
  }

  /**
   * Runs a read-only policy simulation against candidate records (#720).
   *
   * Complexity (for N records, J restricted jurisdictions, A affected records, cap L):
   *   Time:  O(J + N) — configs are compiled once into O(1) Set evaluators before the loop.
   *   Space: O(J + min(A, L)) when maxExamples is bounded; O(J + A) when uncapped.
   */
  simulatePolicyChange(input: PolicySimulationInput): PolicySimulationResult {
    // 1. Authorization check — O(1)
    const normalizedRole =
      typeof input?.userRole === 'string' ? input.userRole.trim().toUpperCase() : '';
    if (!ALLOWED_SIMULATION_ROLES.has(normalizedRole)) {
      throw new ForbiddenException('Only maintainers or admins can run policy simulations');
    }

    if (!input.proposedConfig || typeof input.proposedConfig !== 'object' || Array.isArray(input.proposedConfig)) {
      throw new BadRequestException('Invalid policy configuration: proposedConfig must be an object');
    }

    if (
      input.simulationId !== undefined &&
      (typeof input.simulationId !== 'string' ||
        !input.simulationId.trim() ||
        input.simulationId.length > MAX_SIMULATION_ID_LENGTH)
    ) {
      throw new BadRequestException(
        `simulationId must be a non-empty string of at most ${MAX_SIMULATION_ID_LENGTH} characters`,
      );
    }

    if (
      input.maxExamples !== undefined &&
      (!Number.isInteger(input.maxExamples) || input.maxExamples < 0)
    ) {
      throw new BadRequestException('maxExamples must be a non-negative integer');
    }

    // 2. Snapshot current policy config & check optimistic concurrency token
    const currentConfig = this.policyService.getPolicyConfiguration();
    const configHash = this.hashConfig(currentConfig);
    if (input.expectedConfigHash && input.expectedConfigHash !== configHash) {
      throw new ConflictException(
        'Live policy configuration changed since expectedConfigHash was captured; refresh and re-simulate',
      );
    }

    // 3. Construct temporary simulated policy config & validate merged invariants
    const simulatedConfig: PolicyConfiguration = {
      ...currentConfig,
      ...input.proposedConfig,
    };
    this.validateProposedConfig(input.proposedConfig, simulatedConfig);

    const targetRecords = input.records ?? this.getDefaultSimulationDataset();
    if (!Array.isArray(targetRecords)) {
      throw new BadRequestException('records must be an array');
    }
    if (targetRecords.length > MAX_SIMULATION_RECORDS) {
      throw new BadRequestException(
        `Simulation dataset exceeds maximum limit of ${MAX_SIMULATION_RECORDS} records`,
      );
    }

    // 4. Idempotent retry resolution when simulationId is supplied — O(1) lookup
    const simulationId = input.simulationId?.trim();
    const requestFingerprint = simulationId
      ? this.computeRequestFingerprint(normalizedRole, configHash, input.proposedConfig, targetRecords, input.maxExamples)
      : '';
    if (simulationId) {
      const cached = this.simulationCache.get(simulationId);
      if (cached) {
        if (cached.requestFingerprint !== requestFingerprint) {
          throw new ConflictException(
            `simulationId ${simulationId} was already used for a different policy simulation request`,
          );
        }
        return this.cloneResult(cached.result);
      }
    }

    // 5. Pre-compile both policy evaluators ONCE — O(J) instead of O(N * J)
    const baselineCompiled = this.compileConfig(currentConfig);
    const simulatedCompiled = this.compileConfig(simulatedConfig);

    const exampleLimit = input.maxExamples ?? Number.POSITIVE_INFINITY;
    const affectedExamples: AffectedRecordExample[] = [];
    let affectedCount = 0;
    let unaffectedCount = 0;
    let newlyBlocked = 0;
    let newlyAllowed = 0;
    let violationSetChanged = 0;
    const riskWarnings: string[] = [];

    // 6. Single-pass read-only differential evaluation — O(N)
    for (const record of targetRecords) {
      const recordId = record.id || `bond_${record.bondId}_${record.investorAddress}`;
      const amount = this.parseRecordAmount(record.amount, recordId);

      const previousOutcome = this.evaluateCompiled(baselineCompiled, record, amount);
      const simulatedOutcome = this.evaluateCompiled(simulatedCompiled, record, amount);

      const oldRuleSet = new Set(previousOutcome.violations.map((v) => v.rule));
      const newRuleSet = new Set(simulatedOutcome.violations.map((v) => v.rule));

      const addedRules: string[] = [];
      for (const rule of newRuleSet) {
        if (!oldRuleSet.has(rule)) addedRules.push(rule);
      }
      const removedRules: string[] = [];
      for (const rule of oldRuleSet) {
        if (!newRuleSet.has(rule)) removedRules.push(rule);
      }

      const statusFlipped = previousOutcome.allowed !== simulatedOutcome.allowed;
      const rulesChanged = addedRules.length > 0 || removedRules.length > 0;

      if (statusFlipped || rulesChanged) {
        affectedCount++;
        const changes: string[] = [];

        if (previousOutcome.allowed && !simulatedOutcome.allowed) {
          newlyBlocked++;
          changes.push('Status changed from APPROVED to DISAPPROVED');
        } else if (!previousOutcome.allowed && simulatedOutcome.allowed) {
          newlyAllowed++;
          changes.push('Status changed from DISAPPROVED to APPROVED');
        } else {
          violationSetChanged++;
        }

        if (addedRules.length > 0) {
          changes.push(`Triggered new violation rules: ${addedRules.join(', ')}`);
        }
        if (removedRules.length > 0) {
          changes.push(`Resolved previous violation rules: ${removedRules.join(', ')}`);
        }

        if (affectedExamples.length < exampleLimit) {
          affectedExamples.push({
            recordId,
            previousOutcome,
            simulatedOutcome,
            changes,
          });
        }
      } else {
        unaffectedCount++;
      }
    }

    // 7. Generate risk warnings
    if (affectedCount > 0 && targetRecords.length > 0) {
      const percentage = Math.round((affectedCount / targetRecords.length) * 100);
      if (percentage >= 20) {
        riskWarnings.push(
          `High Impact Warning: ${percentage}% of evaluated records will be affected by this policy change.`,
        );
      }
    }

    if (
      input.proposedConfig.restrictedJurisdictions &&
      input.proposedConfig.restrictedJurisdictions.length > 0
    ) {
      riskWarnings.push(
        `Jurisdiction Restriction: Adding ${input.proposedConfig.restrictedJurisdictions.join(', ')} will block investors in those regions.`,
      );
    }

    // 8. Verify read-only invariant (current policy config remained untouched)
    const postSimulationHash = this.hashConfig(this.policyService.getPolicyConfiguration());
    if (configHash !== postSimulationHash) {
      this.logger.error('CRITICAL: Production policy state was mutated during simulation!');
      throw new Error('Simulation state mutation detected');
    }

    const result: PolicySimulationResult = {
      isReadOnlyConfirmed: true,
      totalEvaluated: targetRecords.length,
      affectedCount,
      unaffectedCount,
      affectedExamples,
      riskWarnings,
      configHash,
      impactSummary: {
        newlyBlocked,
        newlyAllowed,
        violationSetChanged,
        truncatedExamples: affectedExamples.length < affectedCount,
      },
    };

    if (simulationId) {
      this.simulationCache.set(simulationId, {
        requestFingerprint,
        result: this.cloneResult(result),
      });
      if (this.simulationCache.size > MAX_SIMULATION_CACHE_ENTRIES) {
        const oldestKey = this.simulationCache.keys().next().value as string;
        this.simulationCache.delete(oldestKey);
      }
    }

    return result;
  }

  private validateProposedConfig(
    proposed: Partial<PolicyConfiguration>,
    merged: PolicyConfiguration,
  ): void {
    for (const key of ['minSubscriptionAmount', 'maxSubscriptionAmount', 'maxTotalHoldings'] as const) {
      const raw = proposed[key];
      if (raw !== undefined) {
        let parsed: bigint;
        try {
          parsed = BigInt(raw);
        } catch {
          throw new BadRequestException(`Invalid policy configuration: ${key} must be a valid integer`);
        }
        if (parsed < BigInt(0)) {
          throw new BadRequestException(`Invalid policy configuration: ${key} must be non-negative`);
        }
      }
    }

    if (
      merged.minSubscriptionAmount !== undefined &&
      merged.maxSubscriptionAmount !== undefined &&
      BigInt(merged.minSubscriptionAmount) > BigInt(merged.maxSubscriptionAmount)
    ) {
      throw new BadRequestException(
        'Invalid policy configuration: minSubscriptionAmount cannot exceed maxSubscriptionAmount',
      );
    }

    if (proposed.redeemptionPenaltyPercentage !== undefined) {
      const pct = proposed.redeemptionPenaltyPercentage;
      if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new BadRequestException(
          'Invalid policy configuration: redeemptionPenaltyPercentage must be between 0 and 100',
        );
      }
    }

    for (const key of ['earlyRedemptionMinDaysRemaining', 'maturityWarningDays'] as const) {
      const value = proposed[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        throw new BadRequestException(
          `Invalid policy configuration: ${key} must be a non-negative finite number`,
        );
      }
    }

    if (proposed.restrictedJurisdictions !== undefined) {
      if (
        !Array.isArray(proposed.restrictedJurisdictions) ||
        proposed.restrictedJurisdictions.some(
          (code) => typeof code !== 'string' || !JURISDICTION_CODE.test(code),
        )
      ) {
        throw new BadRequestException(
          'Invalid policy configuration: restrictedJurisdictions entries must be letter-only jurisdiction codes',
        );
      }
    }
  }

  private compileConfig(config: PolicyConfiguration): CompiledPolicyConfig {
    const restricted = new Set<string>();
    if (config.restrictedJurisdictions) {
      for (const code of config.restrictedJurisdictions) {
        restricted.add(code.toUpperCase());
      }
    }
    return {
      minSubscriptionAmount:
        config.minSubscriptionAmount !== undefined ? BigInt(config.minSubscriptionAmount) : undefined,
      maxSubscriptionAmount:
        config.maxSubscriptionAmount !== undefined ? BigInt(config.maxSubscriptionAmount) : undefined,
      restrictedJurisdictions: restricted,
    };
  }

  private evaluateCompiled(
    config: CompiledPolicyConfig,
    context: PolicyEvaluationContext,
    amount: bigint,
  ): PolicyEvaluationResult {
    const violations: PolicyViolation[] = [];

    if (context.jurisdiction && config.restrictedJurisdictions.has(context.jurisdiction.toUpperCase())) {
      violations.push({
        rule: 'jurisdiction_restricted',
        severity: 'error',
        message: `Investor in jurisdiction ${context.jurisdiction} is not eligible for this bond`,
      });
    }

    if (config.minSubscriptionAmount && amount < config.minSubscriptionAmount) {
      violations.push({
        rule: 'minimum_subscription_amount',
        severity: 'error',
        message: `Subscription amount must be at least ${config.minSubscriptionAmount}`,
      });
    }

    if (config.maxSubscriptionAmount && amount > config.maxSubscriptionAmount) {
      violations.push({
        rule: 'maximum_subscription_amount',
        severity: 'error',
        message: `Subscription amount cannot exceed ${config.maxSubscriptionAmount}`,
      });
    }

    const errorCount = violations.length;
    return {
      allowed: errorCount === 0,
      code: errorCount > 0 ? 'SUBSCRIPTION_POLICY_VIOLATION' : 'APPROVED',
      message:
        errorCount > 0
          ? `Subscription violates ${errorCount} policy rule(s)`
          : 'Subscription is policy-compliant',
      violations,
    };
  }

  private parseRecordAmount(raw: bigint | string | number, recordId: string): bigint {
    let parsed: bigint;
    try {
      parsed = typeof raw === 'bigint' ? raw : BigInt(raw);
    } catch {
      throw new BadRequestException(`Invalid subscription amount on record ${recordId}`);
    }
    if (parsed < BigInt(0)) {
      throw new BadRequestException(`Subscription amount on record ${recordId} must be non-negative`);
    }
    return parsed;
  }

  private hashConfig(config: PolicyConfiguration): string {
    const normalized = {
      ...config,
      restrictedJurisdictions: config.restrictedJurisdictions
        ? [...new Set(config.restrictedJurisdictions.map((c) => c.toUpperCase()))].sort()
        : [],
    };
    return createHash('sha256')
      .update(stableStringify(this.toJsonSafe(normalized)))
      .digest('hex');
  }

  private computeRequestFingerprint(
    actorRole: string,
    configHash: string,
    proposedConfig: Partial<PolicyConfiguration>,
    records: Array<PolicyEvaluationContext & { id?: string }>,
    maxExamples: number | undefined,
  ): string {
    return createHash('sha256')
      .update(
        stableStringify(
          this.toJsonSafe({
            actorRole,
            configHash,
            proposedConfig,
            records,
            maxExamples: maxExamples ?? null,
          }),
        ),
      )
      .digest('hex');
  }

  private toJsonSafe(value: unknown): unknown {
    if (typeof value === 'bigint') return value.toString();
    if (Array.isArray(value)) return value.map((item) => this.toJsonSafe(item));
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [k, this.toJsonSafe(v)]),
      );
    }
    return value;
  }

  private cloneResult(source: PolicySimulationResult): PolicySimulationResult {
    return {
      ...source,
      riskWarnings: [...source.riskWarnings],
      impactSummary: { ...source.impactSummary },
      affectedExamples: source.affectedExamples.map((example) => ({
        recordId: example.recordId,
        changes: [...example.changes],
        previousOutcome: {
          ...example.previousOutcome,
          violations: example.previousOutcome.violations.map((v) => ({ ...v })),
        },
        simulatedOutcome: {
          ...example.simulatedOutcome,
          violations: example.simulatedOutcome.violations.map((v) => ({ ...v })),
        },
      })),
    };
  }

  private getDefaultSimulationDataset(): Array<PolicyEvaluationContext & { id?: string }> {
    return [
      {
        id: 'rec_US_1000',
        bondId: 1,
        investorAddress: 'GBRPYHIZ2AA323456789012345678901234567890123456789012345',
        amount: BigInt('10000'),
        timestamp: 1700000000000,
        jurisdiction: 'US',
      },
      {
        id: 'rec_EU_500',
        bondId: 1,
        investorAddress: 'GCSOMESUBSCRIBERADDRESS234567890123456789012345678901',
        amount: BigInt('500'),
        timestamp: 1700000000000,
        jurisdiction: 'EU',
      },
      {
        id: 'rec_KY_2000000000000',
        bondId: 2,
        investorAddress: 'GCLARGEINVESTORADDRESS2345678901234567890123456789012',
        amount: BigInt('2000000000000'),
        timestamp: 1700000000000,
        jurisdiction: 'KY',
      },
    ];
  }
}
