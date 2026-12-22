import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Role } from '../../auth/rbac';
import { KycStatus } from '../../common/interfaces/authenticated-request.interface';
import {
  PostRuleChangeComplianceCheck,
  PostRuleChangeComplianceStatus,
  TrancheType,
  VersionedRuleset,
} from '../interfaces/compliance.interface';
import { computeRulesetAuditHash } from '../rules/default-ruleset';
import { ComplianceRulesEngine } from './compliance-rules.engine';

export interface MigrationActor {
  actorId: string;
  role: string;
}

export interface HolderMigrationPosition {
  holderAddress: string;
  bondId: number;
  tranche: TrancheType;
  jurisdiction: string;
  holdingAmount: string;
  holdingAcquiredTimestamp: number;
  kycRecord?: {
    status: KycStatus;
    expiresAt?: number | null;
  };
}

export interface HolderMigrationOutcome {
  holderAddress: string;
  bondId: number;
  jurisdiction: string;
  holdingAmount: string;
  previousStatus: PostRuleChangeComplianceStatus;
  newStatus: PostRuleChangeComplianceStatus;
  complianceCheck: PostRuleChangeComplianceCheck;
}

export interface JurisdictionMigrationRequest {
  migrationId: string;
  targetRuleset: VersionedRuleset;
  holders: HolderMigrationPosition[];
  ruleChangedTimestamp?: number;
  gracePeriodDays?: number;
  /** Optional persistence callback invoked once per holder (supports failure/retry testing). */
  onHolderMigrated?: (outcome: HolderMigrationOutcome) => Promise<void> | void;
}

export type JurisdictionMigrationStatus =
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'rolled_back';

export interface JurisdictionMigrationReport {
  migrationId: string;
  fromVersion: string;
  toVersion: string;
  status: JurisdictionMigrationStatus;
  totalHolders: number;
  processedHolders: number;
  compliantCount: number;
  gracePeriodCount: number;
  expiredCount: number;
  /** Exact BigInt sum of all holder balances before migration. */
  totalHoldingsBefore: string;
  /** Exact BigInt sum of all holder balances after migration (must equal before). */
  totalHoldingsAfter: string;
  outcomes: HolderMigrationOutcome[];
  executedBy: string;
  executedAt: string;
  rolledBackBy?: string;
  rolledBackAt?: string;
  rollbackReason?: string;
}

const AUTHORIZED_MIGRATION_ROLES = new Set<string>([Role.MAINTAINER, 'admin']);

/**
 * Jurisdiction-rule migration coordinator for existing bond holders (#779).
 *
 * Guarantees:
 * - Authorization: only `maintainer` / `admin` may execute or roll back migrations.
 * - Integrity: target ruleset SHA-256 `auditHash` is verified before activation.
 * - Financial invariants: holder balances are strictly conserved (`totalHoldingsBefore === totalHoldingsAfter`),
 *   and newly non-compliant holders enter a non-punitive grace period rather than losing principal.
 * - Safe retry & rollback: per-holder checkpoints allow idempotent resume after transient
 *   failures, and `rollbackMigration` restores the prior ruleset cleanly.
 */
@Injectable()
export class JurisdictionRuleMigrationService {
  private readonly logger = new Logger(JurisdictionRuleMigrationService.name);
  private readonly reports = new Map<string, JurisdictionMigrationReport>();
  private readonly checkpoints = new Map<string, Map<string, HolderMigrationOutcome>>();

  constructor(private readonly rulesEngine: ComplianceRulesEngine) {}

  getMigrationReport(migrationId: string): JurisdictionMigrationReport | undefined {
    const report = this.reports.get(migrationId);
    return report ? { ...report, outcomes: [...report.outcomes] } : undefined;
  }

  /**
   * Executes (or idempotently resumes) a holder jurisdiction-rule migration.
   */
  async executeMigration(
    actor: MigrationActor | undefined,
    request: JurisdictionMigrationRequest,
  ): Promise<JurisdictionMigrationReport> {
    this.assertAuthorized(actor, 'execute jurisdiction-rule migrations');

    if (!request.migrationId || !request.migrationId.trim()) {
      throw new BadRequestException('migrationId is required');
    }

    // Idempotent retry: already completed migration returns cached report without re-running.
    const existing = this.reports.get(request.migrationId);
    if (existing && existing.status === 'completed') {
      return { ...existing, outcomes: [...existing.outcomes] };
    }

    // 1. Validate target ruleset integrity before mutating engine state.
    this.validateTargetRuleset(request.targetRuleset);

    // 2. Validate holder balances and compute pre-migration financial invariant sum.
    const totalHoldingsBefore = this.computeTotalHoldings(request.holders);

    const previousRuleset = existing
      ? this.rulesEngine.getRuleset(existing.fromVersion)
      : this.rulesEngine.getActiveRuleset();

    const checkpointMap =
      this.checkpoints.get(request.migrationId) ?? new Map<string, HolderMigrationOutcome>();
    this.checkpoints.set(request.migrationId, checkpointMap);

    // Evaluate baseline status under previous ruleset for any not-yet-checkpointed holders.
    this.rulesEngine.activateRuleset(previousRuleset.version);
    const baselineStatuses = new Map<string, PostRuleChangeComplianceStatus>();
    for (const holder of request.holders) {
      const hKey = this.holderKey(holder);
      if (checkpointMap.has(hKey)) continue;
      const beforeCheck = this.rulesEngine.evaluatePostRuleChangeCompliance({
        holderAddress: holder.holderAddress,
        jurisdiction: holder.jurisdiction,
        bondId: holder.bondId,
        tranche: holder.tranche,
        holdingAmount: holder.holdingAmount,
        holdingAcquiredTimestamp: holder.holdingAcquiredTimestamp,
        ruleChangedTimestamp: request.ruleChangedTimestamp,
        gracePeriodDays: request.gracePeriodDays,
        kycRecord: holder.kycRecord,
      });
      baselineStatuses.set(hKey, beforeCheck.status);
    }

    // 3. Register and activate target ruleset.
    this.rulesEngine.registerRuleset(request.targetRuleset);
    this.rulesEngine.activateRuleset(request.targetRuleset.version);

    const report: JurisdictionMigrationReport = existing ?? {
      migrationId: request.migrationId,
      fromVersion: previousRuleset.version,
      toVersion: request.targetRuleset.version,
      status: 'in_progress',
      totalHolders: request.holders.length,
      processedHolders: checkpointMap.size,
      compliantCount: 0,
      gracePeriodCount: 0,
      expiredCount: 0,
      totalHoldingsBefore: totalHoldingsBefore.toString(),
      totalHoldingsAfter: totalHoldingsBefore.toString(),
      outcomes: [],
      executedBy: actor!.actorId,
      executedAt: new Date().toISOString(),
    };
    report.status = 'in_progress';
    this.reports.set(request.migrationId, report);

    try {
      for (const holder of request.holders) {
        const hKey = this.holderKey(holder);
        if (checkpointMap.has(hKey)) {
          // Already checkpointed on a prior attempt — skip to preserve idempotency.
          continue;
        }

        const afterCheck = this.rulesEngine.evaluatePostRuleChangeCompliance({
          holderAddress: holder.holderAddress,
          jurisdiction: holder.jurisdiction,
          bondId: holder.bondId,
          tranche: holder.tranche,
          holdingAmount: holder.holdingAmount,
          holdingAcquiredTimestamp: holder.holdingAcquiredTimestamp,
          ruleChangedTimestamp: request.ruleChangedTimestamp,
          gracePeriodDays: request.gracePeriodDays,
          kycRecord: holder.kycRecord,
        });

        const outcome: HolderMigrationOutcome = {
          holderAddress: holder.holderAddress,
          bondId: holder.bondId,
          jurisdiction: holder.jurisdiction,
          holdingAmount: holder.holdingAmount,
          previousStatus:
            baselineStatuses.get(hKey) ?? PostRuleChangeComplianceStatus.COMPLIANT,
          newStatus: afterCheck.status,
          complianceCheck: afterCheck,
        };

        if (request.onHolderMigrated) {
          await request.onHolderMigrated(outcome);
        }

        checkpointMap.set(hKey, outcome);
        report.processedHolders = checkpointMap.size;
      }
    } catch (error) {
      // Revert active ruleset to previous version on mid-migration failure while
      // keeping per-holder checkpoints intact for safe retry.
      this.rulesEngine.activateRuleset(previousRuleset.version);
      report.status = 'failed';
      report.outcomes = Array.from(checkpointMap.values());
      this.recomputeCounts(report);
      throw error;
    }

    const allOutcomes = request.holders.map((h) => checkpointMap.get(this.holderKey(h))!);
    const totalHoldingsAfter = allOutcomes.reduce(
      (sum, o) => sum + BigInt(o.holdingAmount),
      0n,
    );

    if (totalHoldingsAfter !== totalHoldingsBefore) {
      // Defensive invariant check — should never happen since migration never mutates balances.
      this.rulesEngine.activateRuleset(previousRuleset.version);
      report.status = 'failed';
      throw new BadRequestException(
        `Financial invariant violation: total holdings changed from ${totalHoldingsBefore} to ${totalHoldingsAfter}`,
      );
    }

    report.outcomes = allOutcomes;
    report.processedHolders = allOutcomes.length;
    report.totalHoldingsAfter = totalHoldingsAfter.toString();
    report.status = 'completed';
    this.recomputeCounts(report);

    this.logger.log(
      `Jurisdiction migration ${request.migrationId} (${report.fromVersion} -> ${report.toVersion}) completed for ${report.totalHolders} holders`,
    );

    return { ...report, outcomes: [...report.outcomes] };
  }

  /**
   * Authorization-guarded rollback of a jurisdiction-rule migration back to
   * `fromVersion`. Idempotent when already rolled back.
   */
  rollbackMigration(
    actor: MigrationActor | undefined,
    migrationId: string,
    reason?: string,
  ): JurisdictionMigrationReport {
    this.assertAuthorized(actor, 'roll back jurisdiction-rule migrations');

    const report = this.reports.get(migrationId);
    if (!report) {
      throw new BadRequestException(`Migration ${migrationId} not found`);
    }

    if (report.status === 'rolled_back') {
      return { ...report, outcomes: [...report.outcomes] };
    }

    this.rulesEngine.activateRuleset(report.fromVersion);
    report.status = 'rolled_back';
    report.rolledBackBy = actor!.actorId;
    report.rolledBackAt = new Date().toISOString();
    report.rollbackReason = reason;

    this.logger.warn(
      `Jurisdiction migration ${migrationId} rolled back to ${report.fromVersion} by ${actor!.actorId}`,
    );

    return { ...report, outcomes: [...report.outcomes] };
  }

  private holderKey(holder: HolderMigrationPosition): string {
    return `${holder.bondId}:${holder.holderAddress}`;
  }

  private assertAuthorized(actor: MigrationActor | undefined, action: string): void {
    if (!actor || !actor.actorId || !AUTHORIZED_MIGRATION_ROLES.has(actor.role)) {
      throw new ForbiddenException(
        `Forbidden: only maintainer or admin roles may ${action}`,
      );
    }
  }

  private validateTargetRuleset(ruleset: VersionedRuleset): void {
    if (!ruleset || !ruleset.version || !ruleset.jurisdictions || !ruleset.defaultRule) {
      throw new BadRequestException('Invalid target ruleset: missing required fields');
    }
    const expectedHash = computeRulesetAuditHash({
      version: ruleset.version,
      effectiveDate: ruleset.effectiveDate,
      jurisdictions: ruleset.jurisdictions,
      defaultRule: ruleset.defaultRule,
    });
    if (ruleset.auditHash !== expectedHash) {
      throw new BadRequestException(
        `Target ruleset ${ruleset.version} failed auditHash integrity verification`,
      );
    }
  }

  private computeTotalHoldings(holders: HolderMigrationPosition[]): bigint {
    let total = 0n;
    for (const holder of holders) {
      if (
        typeof holder.holdingAmount !== 'string' ||
        !/^\d+$/.test(holder.holdingAmount.trim())
      ) {
        throw new BadRequestException(
          `Invalid holdingAmount "${holder.holdingAmount}" for holder ${holder.holderAddress}`,
        );
      }
      total += BigInt(holder.holdingAmount);
    }
    return total;
  }

  private recomputeCounts(report: JurisdictionMigrationReport): void {
    let compliant = 0;
    let grace = 0;
    let expired = 0;
    for (const o of report.outcomes) {
      if (o.newStatus === PostRuleChangeComplianceStatus.COMPLIANT) compliant += 1;
      else if (o.newStatus === PostRuleChangeComplianceStatus.NON_COMPLIANT_GRACE_PERIOD) grace += 1;
      else if (o.newStatus === PostRuleChangeComplianceStatus.NON_COMPLIANT_EXPIRED) expired += 1;
    }
    report.compliantCount = compliant;
    report.gracePeriodCount = grace;
    report.expiredCount = expired;
  }
}
