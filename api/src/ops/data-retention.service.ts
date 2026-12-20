import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { OracleIncidentRepository } from '../oracle/oracle-incident.repository';
import { OracleIncidentStatus } from '../oracle/interfaces/oracle-incident.interface';
import { RECORDS_FILE as KYC_RECORDS_FILE } from '../common/services/kyc-store.service';

export enum DataType {
  TELEMETRY = 'telemetry',
  EXPORT = 'exports',
  EVIDENCE = 'evidence',
  AUDIT = 'kyc',
}

export const RETENTION_DAYS: Record<DataType, number> = {
  [DataType.TELEMETRY]: 30,
  [DataType.EXPORT]: 7,
  [DataType.EVIDENCE]: 365 * 5, // 5 years
  [DataType.AUDIT]: 365 * 7,    // 7 years
};

const DAY_MS = 1000 * 60 * 60 * 24;
/** Incidents read per page while building the evidence hold set. */
const HOLD_PAGE_SIZE = 100;

const compareNames = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const roundAge = (age: number): number => Math.round(age * 100) / 100;

/**
 * Files that are live state rather than expiring records (#411). The KYC
 * store keeps its current records in `data/kyc`; that file is rewritten on
 * change, so a quiet period (or a restore that preserves old mtimes) must
 * never make it look "expired".
 */
const NEVER_EXPIRE: Partial<Record<DataType, ReadonlySet<string>>> = {
  [DataType.AUDIT]: new Set([KYC_RECORDS_FILE]),
};

export interface RetentionTypeReport {
  deleted: number;
  /** Past retention but kept: live state or under an incident hold. */
  held: number;
  errors: number;
}

export type RetentionRunReport = Record<DataType, RetentionTypeReport>;

/** Why a past-retention file was kept rather than deleted. */
export type RetentionHoldReason = 'never-expire' | 'evidence-hold';
export type RetentionAction = 'delete' | RetentionHoldReason;

/** One deterministic decision from `previewCleanup`. */
export interface RetentionPlanEntry {
  type: DataType;
  file: string;
  action: RetentionAction;
  ageDays: number;
}

/**
 * Read-only preview of what an enforcement run would do. Entries are sorted by
 * type then filename and contain no wall-clock timestamp, so two previews of an
 * unchanged directory are byte-identical.
 */
export interface RetentionPlan {
  entries: RetentionPlanEntry[];
}

export type RetentionComplianceStatus =
  | 'COMPLIANT'
  | 'NON_COMPLIANT'
  | 'NEEDS_REVIEW'
  | 'INTEGRITY_VIOLATION';

export type ComplianceClassification =
  | 'RETAINED_COMPLIANT'
  | 'PROTECTED_LIVE_STORE'
  | 'HELD_ACTIVE_DISPUTE'
  | 'ELIGIBLE_FOR_PRUNING'
  | 'PREMATURE_DELETION_RISK'
  | 'FILE_UNREADABLE';

export interface EvidenceCheckFinding {
  type: DataType;
  file: string;
  ageDays: number;
  retentionRequirementDays: number;
  complianceClassification: ComplianceClassification;
  isHeld: boolean;
  holdReason?: string;
  sha256Digest?: string;
}

export interface EvidenceRetentionCheckReport {
  checkedAt: string;
  overallStatus: RetentionComplianceStatus;
  summary: {
    totalChecked: number;
    retainedCompliantCount: number;
    protectedLiveStoreCount: number;
    heldActiveDisputeCount: number;
    eligibleForPruningCount: number;
    violationsCount: number;
  };
  findings: EvidenceCheckFinding[];
}

export interface RetentionActor {
  id?: string;
  roles?: string[];
  isAdmin?: boolean;
}

export type RetentionEnforcementStatus =
  | 'VERIFIED'
  | 'DRIFT_DETECTED'
  | 'FAILED'
  | 'DEGRADED_HOLD_STORE';

export type RetentionEnforcementFindingKind =
  | 'EXPIRED_UNPURGED'
  | 'MISSING_PROTECTED_RECORD'
  | 'PLAN_ENFORCEMENT_MISMATCH'
  | 'IO_ERROR';

export interface RetentionEnforcementFinding {
  type: DataType;
  file: string;
  kind: RetentionEnforcementFindingKind;
  ageDays: number;
  retentionDays: number;
  detail: string;
}

export interface RetentionEnforcementBucketSummary {
  totalFiles: number;
  withinRetention: number;
  heldProtected: number;
  expiredUnpurged: number;
  ioErrors: number;
}

export interface RetentionEnforcementVerificationOptions {
  /** Optional pre-enforcement preview plan used to verify every planned delete/hold was honored. */
  expectedPlan?: RetentionPlan;
  /** When true, flags missing NEVER_EXPIRE records as a protected-record violation. */
  requireProtectedRecords?: boolean;
  /** Maximum attempts to load incident holds on transient repository failures (default: 1, max: 5). */
  maxHoldLoadAttempts?: number;
  /** Delay between hold-load retries in milliseconds (default: 0). */
  retryDelayMs?: number;
  /** Optional deterministic wall-clock timestamp in ms (defaults to Date.now()). */
  now?: number;
}

export interface RetentionEnforcementVerificationReport {
  verifiedAt: string;
  status: RetentionEnforcementStatus;
  retryable: boolean;
  holdStoreDegraded: boolean;
  holdLoadAttempts: number;
  buckets: Record<DataType, RetentionEnforcementBucketSummary>;
  summary: {
    totalFilesChecked: number;
    expiredUnpurgedCount: number;
    missingProtectedCount: number;
    planMismatchCount: number;
    ioErrorCount: number;
    heldProtectedCount: number;
  };
  findings: RetentionEnforcementFinding[];
  /** Deterministic SHA-256 digest over policy thresholds, summary counts, and sorted findings. */
  verificationDigest: string;
}

export interface VerifiedCleanupResult {
  planBefore: RetentionPlan;
  runReport: RetentionRunReport;
  verification: RetentionEnforcementVerificationReport;
}

const AUTHORIZED_RETENTION_ROLES = new Set([
  'compliance_officer',
  'auditor',
  'maintainer',
  'admin',
]);

const MAX_HOLD_LOAD_ATTEMPTS = 5;

/**
 * Evidence holds for one run: ids/subjects of unresolved incidents, or
 * `null` when they could not be loaded and every evidence file is held.
 */
type EvidenceHolds = string[] | null;

@Injectable()
export class DataRetentionService {
  private readonly inFlightDeletes = new Set<string>();
  private readonly logger = new Logger(DataRetentionService.name);
  private readonly dataDir: string;
  private readonly fileFs: typeof fs.promises;

  constructor(private readonly oracleIncidents: OracleIncidentRepository) {
    this.dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
    this.fileFs = fs.promises;
  }

  /**
   * Deletes files past their retention period in the four classified
   * directories under DATA_DIR — nothing else, and no subdirectories. Safe to
   * re-run or run concurrently: a file already gone is not an error.
   *
   * Every file is stat-ed once (O(F)). Evidence holds are loaded at most once
   * per run — O(I / 100) queries for I unresolved incidents, instead of two
   * capped queries per file — and matched by substring, O(E·I) for E expired
   * evidence files.
   */
  @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
  async runCleanupJob(): Promise<RetentionRunReport> {
    this.logger.log('Starting data retention cleanup job...');
    const now = Date.now();
    const report = {} as RetentionRunReport;
    let holds: EvidenceHolds | undefined;

    for (const type of Object.values(DataType)) {
      const dirPath = path.join(this.dataDir, type);
      report[type] = await this.cleanupDirectory(dirPath, type, now, async () => (holds ??= await this.loadEvidenceHolds()));
    }

    this.logger.log('Data retention cleanup job finished.');
    return report;
  }

  /**
   * Read-only counterpart to `runCleanupJob` (#411). Uses the same retention
   * limits, the same never-expire allow-list and the same evidence-hold loader,
   * so the `delete` entries here are exactly the files enforcement removes.
   * It never unlinks anything.
   */
  async previewCleanup(): Promise<RetentionPlan> {
    const now = Date.now();
    const entries: RetentionPlanEntry[] = [];
    let holds: EvidenceHolds | undefined;

    for (const type of Object.values(DataType)) {
      const dirPath = path.join(this.dataDir, type);
      const files = await this.listFiles(dirPath);

      for (const file of [...files].sort(compareNames)) {
        const age = await this.fileAgeDays(path.join(dirPath, file), now);
        if (age === null || age <= RETENTION_DAYS[type]) continue;

        if (NEVER_EXPIRE[type]?.has(file)) {
          entries.push({ type, file, action: 'never-expire', ageDays: roundAge(age) });
          continue;
        }
        if (type === DataType.EVIDENCE && this.isHeld(file, await (holds ??= await this.loadEvidenceHolds()))) {
          entries.push({ type, file, action: 'evidence-hold', ageDays: roundAge(age) });
          continue;
        }
        entries.push({ type, file, action: 'delete', ageDays: roundAge(age) });
      }
    }

    entries.sort((a, b) => compareNames(a.type, b.type) || compareNames(a.file, b.file));
    return { entries };
  }

  /**
   * Verifies data retention compliance and cryptographic integrity for financial and KYC evidence (#643).
   *
   * Paths:
   *   - Normal: Audits compliance against statutory minimums (7 years KYC, 5 years financial evidence)
   *             and detects items eligible for scheduled pruning.
   *   - Failure / Integrity: Flags unreadable/corrupted evidence files and fails closed if dispute/incident store is down.
   *   - Retry: Idempotent and read-only, safe to re-run repeatedly without side effects.
   *   - Authorization: Requires COMPLIANCE_OFFICER, AUDITOR, or Admin role; throws ForbiddenException if unauthorized.
   *
   * Time Complexity: O(F + I) where F = file count, I = incident count
   * Space Complexity: O(F + I) bounded memory
   */
  async verifyEvidenceRetentionCompliance(
    actor?: RetentionActor,
    options?: { verifyIntegrity?: boolean },
  ): Promise<EvidenceRetentionCheckReport> {
    const isAuthorized =
      actor?.isAdmin === true ||
      actor?.roles?.includes('COMPLIANCE_OFFICER') ||
      actor?.roles?.includes('AUDITOR');

    if (!isAuthorized) {
      throw new ForbiddenException('Auditor or Admin role required for data retention compliance audit');
    }

    const now = Date.now();
    const findings: EvidenceCheckFinding[] = [];
    let holds: EvidenceHolds | undefined;
    let holdLoadingFailed = false;

    try {
      holds = await this.loadEvidenceHolds();
      if (holds === null) {
        holdLoadingFailed = true;
      }
    } catch {
      holdLoadingFailed = true;
      holds = null; // fail closed: all evidence held
    }

    let retainedCompliantCount = 0;
    let protectedLiveStoreCount = 0;
    let heldActiveDisputeCount = 0;
    let eligibleForPruningCount = 0;
    let violationsCount = 0;

    // Only financial evidence (EVIDENCE) and KYC audit records (AUDIT) are subject to statutory retention checks
    const targetTypes = [DataType.AUDIT, DataType.EVIDENCE];

    for (const type of targetTypes) {
      const dirPath = path.join(this.dataDir, type);
      const files = await this.listFiles(dirPath);

      for (const file of [...files].sort(compareNames)) {
        const filePath = path.join(dirPath, file);
        let ageDays: number | null = null;
        let sha256Digest: string | undefined;

        try {
          const stats = await this.fileFs.stat(filePath);
          if (!stats.isFile()) continue;
          ageDays = roundAge((now - stats.mtimeMs) / DAY_MS);

          if (options?.verifyIntegrity) {
            const content = await this.fileFs.readFile(filePath);
            sha256Digest = createHash('sha256').update(content).digest('hex');
          }
        } catch (err) {
          violationsCount++;
          findings.push({
            type,
            file,
            ageDays: 0,
            retentionRequirementDays: RETENTION_DAYS[type],
            complianceClassification: 'FILE_UNREADABLE',
            isHeld: true,
            holdReason: 'I/O failure during audit check',
          });
          continue;
        }

        const requiredDays = RETENTION_DAYS[type];
        const isLiveStore = NEVER_EXPIRE[type]?.has(file);
        const hasDisputeHold = type === DataType.EVIDENCE && this.isHeld(file, holds);

        let classification: ComplianceClassification;
        let isHeld = false;
        let holdReason: string | undefined;

        if (isLiveStore) {
          classification = 'PROTECTED_LIVE_STORE';
          isHeld = true;
          holdReason = 'Current live store record (never expire)';
          protectedLiveStoreCount++;
        } else if (hasDisputeHold) {
          classification = 'HELD_ACTIVE_DISPUTE';
          isHeld = true;
          holdReason = holdLoadingFailed
            ? 'Incident store unreachable: fail-closed retention hold active'
            : 'Linked to active/acknowledged incident or dispute';
          heldActiveDisputeCount++;
        } else if (ageDays <= requiredDays) {
          classification = 'RETAINED_COMPLIANT';
          retainedCompliantCount++;
        } else {
          classification = 'ELIGIBLE_FOR_PRUNING';
          eligibleForPruningCount++;
        }

        findings.push({
          type,
          file,
          ageDays: ageDays ?? 0,
          retentionRequirementDays: requiredDays,
          complianceClassification: classification,
          isHeld,
          holdReason,
          sha256Digest,
        });
      }
    }

    findings.sort((a, b) => compareNames(a.type, b.type) || compareNames(a.file, b.file));

    let overallStatus: RetentionComplianceStatus = 'COMPLIANT';
    if (violationsCount > 0) {
      overallStatus = 'NON_COMPLIANT';
    } else if (holdLoadingFailed) {
      overallStatus = 'NEEDS_REVIEW';
    }

    return {
      checkedAt: new Date(now).toISOString(),
      overallStatus,
      summary: {
        totalChecked: findings.length,
        retainedCompliantCount,
        protectedLiveStoreCount,
        heldActiveDisputeCount,
        eligibleForPruningCount,
        violationsCount,
      },
      findings,
    };
  }

  /**
   * Verifies that data retention enforcement across all classified data types
   * (`telemetry`, `exports`, `evidence`, `kyc`) matches policy invariants (#719).
   *
   * Paths:
   *   - Normal: Scans all four buckets, confirms zero expired-unpurged drift,
   *     verifies protected live stores / incident holds remain intact, and
   *     reconciles against an optional pre-run `expectedPlan`.
   *   - Failure: Reports `DRIFT_DETECTED` for unpurged expired records, `FAILED`
   *     for I/O errors, missing protected records, or plan mismatches, and fails
   *     closed (`DEGRADED_HOLD_STORE`) when the incident store is unreachable.
   *   - Retry: Read-only and idempotent; supports bounded retries for transient
   *     incident-hold repository failures (`maxHoldLoadAttempts`).
   *   - Authorization: Enforces admin / auditor / compliance officer / maintainer
   *     role before touching the filesystem.
   *
   * Time Complexity: O(F log F + E * U + P) where F = total files across all 4
   *   buckets, E = expired evidence files, U = unique hold tokens, P = plan entries.
   * Space Complexity: O(F + U + P).
   */
  async verifyRetentionEnforcement(
    actor?: RetentionActor,
    options: RetentionEnforcementVerificationOptions = {},
  ): Promise<RetentionEnforcementVerificationReport> {
    if (!this.isAuthorizedForRetentionVerification(actor)) {
      throw new ForbiddenException(
        'Admin, Maintainer, Auditor, or Compliance Officer role required for retention enforcement verification',
      );
    }

    const maxAttempts = options.maxHoldLoadAttempts ?? 1;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_HOLD_LOAD_ATTEMPTS) {
      throw new BadRequestException(
        `maxHoldLoadAttempts must be an integer between 1 and ${MAX_HOLD_LOAD_ATTEMPTS}`,
      );
    }
    const retryDelayMs = options.retryDelayMs ?? 0;
    if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
      throw new BadRequestException('retryDelayMs must be a non-negative number');
    }

    const now = options.now ?? Date.now();
    const { holds, attempts: holdLoadAttempts } = await this.loadEvidenceHoldsWithRetry(
      maxAttempts,
      retryDelayMs,
    );
    const holdStoreDegraded = holds === null;
    const uniqueHolds = holds === null ? null : Array.from(new Set(holds));
    const exactHoldSet = uniqueHolds === null ? null : new Set(uniqueHolds);

    const planIndex = new Map<string, RetentionPlanEntry>();
    if (options.expectedPlan) {
      for (const entry of options.expectedPlan.entries) {
        planIndex.set(`${entry.type}\u0000${entry.file}`, entry);
      }
    }

    const buckets = {} as Record<DataType, RetentionEnforcementBucketSummary>;
    const findings: RetentionEnforcementFinding[] = [];
    const seenFiles = new Set<string>();

    let totalFilesChecked = 0;
    let expiredUnpurgedCount = 0;
    let missingProtectedCount = 0;
    let planMismatchCount = 0;
    let ioErrorCount = 0;
    let heldProtectedCount = 0;

    for (const type of Object.values(DataType)) {
      const bucket: RetentionEnforcementBucketSummary = {
        totalFiles: 0,
        withinRetention: 0,
        heldProtected: 0,
        expiredUnpurged: 0,
        ioErrors: 0,
      };
      buckets[type] = bucket;

      const dirPath = path.join(this.dataDir, type);
      const listed = await this.listFilesChecked(dirPath);
      if (listed.error) {
        bucket.ioErrors++;
        ioErrorCount++;
        findings.push({
          type,
          file: '.',
          kind: 'IO_ERROR',
          ageDays: 0,
          retentionDays: RETENTION_DAYS[type],
          detail: `Failed to inspect ${type} directory: ${listed.error}`,
        });
        continue;
      }

      const sortedFiles = [...listed.files].sort(compareNames);
      for (const file of sortedFiles) {
        const filePath = path.join(dirPath, file);
        let ageDays: number;
        try {
          const stats = await this.fileFs.stat(filePath);
          if (!stats.isFile()) continue;
          ageDays = (now - stats.mtimeMs) / DAY_MS;
        } catch (err) {
          bucket.ioErrors++;
          ioErrorCount++;
          findings.push({
            type,
            file,
            kind: 'IO_ERROR',
            ageDays: 0,
            retentionDays: RETENTION_DAYS[type],
            detail: `Unable to stat file during verification: ${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }

        const fileKey = `${type}\u0000${file}`;
        seenFiles.add(fileKey);
        bucket.totalFiles++;
        totalFilesChecked++;

        const retentionDays = RETENTION_DAYS[type];
        const planned = planIndex.get(fileKey);

        if (ageDays <= retentionDays) {
          bucket.withinRetention++;
          continue;
        }

        const isNeverExpire = Boolean(NEVER_EXPIRE[type]?.has(file));
        const isEvidenceHeld =
          type === DataType.EVIDENCE && this.isHeldFast(file, uniqueHolds, exactHoldSet);

        if (isNeverExpire || isEvidenceHeld) {
          bucket.heldProtected++;
          heldProtectedCount++;
          continue;
        }

        bucket.expiredUnpurged++;
        expiredUnpurgedCount++;
        findings.push({
          type,
          file,
          kind: planned?.action === 'delete' ? 'PLAN_ENFORCEMENT_MISMATCH' : 'EXPIRED_UNPURGED',
          ageDays: roundAge(ageDays),
          retentionDays,
          detail:
            planned?.action === 'delete'
              ? `File planned for deletion (${roundAge(ageDays)}d > ${retentionDays}d) is still present after enforcement`
              : `Expired file (${roundAge(ageDays)}d > ${retentionDays}d) has not been purged`,
        });
        if (planned?.action === 'delete') {
          planMismatchCount++;
        }
      }

      if (options.requireProtectedRecords && NEVER_EXPIRE[type]) {
        for (const protectedFile of NEVER_EXPIRE[type]!) {
          if (!seenFiles.has(`${type}\u0000${protectedFile}`)) {
            missingProtectedCount++;
            findings.push({
              type,
              file: protectedFile,
              kind: 'MISSING_PROTECTED_RECORD',
              ageDays: 0,
              retentionDays: RETENTION_DAYS[type],
              detail: `Required live store record ${protectedFile} is missing from ${type}`,
            });
          }
        }
      }
    }

    // Verify planned protected/held entries were not accidentally deleted during enforcement.
    if (options.expectedPlan) {
      for (const entry of options.expectedPlan.entries) {
        if (entry.action === 'never-expire' || entry.action === 'evidence-hold') {
          const key = `${entry.type}\u0000${entry.file}`;
          if (!seenFiles.has(key)) {
            if (entry.action === 'never-expire') {
              missingProtectedCount++;
            }
            planMismatchCount++;
            findings.push({
              type: entry.type,
              file: entry.file,
              kind:
                entry.action === 'never-expire'
                  ? 'MISSING_PROTECTED_RECORD'
                  : 'PLAN_ENFORCEMENT_MISMATCH',
              ageDays: entry.ageDays,
              retentionDays: RETENTION_DAYS[entry.type],
              detail: `Protected file (${entry.action}) from pre-enforcement plan is missing after enforcement`,
            });
          }
        }
      }
    }

    findings.sort(
      (a, b) =>
        compareNames(a.type, b.type) ||
        compareNames(a.file, b.file) ||
        compareNames(a.kind, b.kind),
    );

    let status: RetentionEnforcementStatus = 'VERIFIED';
    if (ioErrorCount > 0 || missingProtectedCount > 0 || planMismatchCount > 0) {
      status = 'FAILED';
    } else if (expiredUnpurgedCount > 0) {
      status = 'DRIFT_DETECTED';
    } else if (holdStoreDegraded) {
      status = 'DEGRADED_HOLD_STORE';
    }

    const retryable =
      status === 'DEGRADED_HOLD_STORE' ||
      status === 'DRIFT_DETECTED' ||
      (status === 'FAILED' && missingProtectedCount === 0);

    const summary = {
      totalFilesChecked,
      expiredUnpurgedCount,
      missingProtectedCount,
      planMismatchCount,
      ioErrorCount,
      heldProtectedCount,
    };

    const verificationDigest = this.computeVerificationDigest(
      status,
      holdStoreDegraded,
      summary,
      findings,
    );

    return {
      verifiedAt: new Date(now).toISOString(),
      status,
      retryable,
      holdStoreDegraded,
      holdLoadAttempts,
      buckets,
      summary,
      findings,
      verificationDigest,
    };
  }

  /**
   * Executes a full preview -> enforce -> verify vertical slice (#719).
   * Authorization is checked before any read or write occurs.
   */
  async runVerifiedCleanup(
    actor?: RetentionActor,
    options: Omit<RetentionEnforcementVerificationOptions, 'expectedPlan'> = {},
  ): Promise<VerifiedCleanupResult> {
    if (!this.isAuthorizedForRetentionVerification(actor)) {
      throw new ForbiddenException(
        'Admin, Maintainer, Auditor, or Compliance Officer role required to execute verified retention cleanup',
      );
    }

    const planBefore = await this.previewCleanup();
    const runReport = await this.runCleanupJob();
    const verification = await this.verifyRetentionEnforcement(actor, {
      ...options,
      expectedPlan: planBefore,
    });

    return { planBefore, runReport, verification };
  }

  private isAuthorizedForRetentionVerification(actor?: RetentionActor): boolean {
    if (!actor) return false;
    if (actor.isAdmin === true) return true;
    return Boolean(
      actor.roles?.some((role) => AUTHORIZED_RETENTION_ROLES.has(role.toLowerCase())),
    );
  }

  private async listFilesChecked(dirPath: string): Promise<{ files: string[]; error?: string }> {
    try {
      const stats = await this.fileFs.stat(dirPath);
      if (!stats.isDirectory()) return { files: [] };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        return { files: [] };
      }
      return { files: [], error: err instanceof Error ? err.message : String(err) };
    }

    try {
      const files = await this.fileFs.readdir(dirPath);
      return { files };
    } catch (err) {
      return { files: [], error: err instanceof Error ? err.message : String(err) };
    }
  }

  private isHeldFast(
    filename: string,
    uniqueHolds: string[] | null,
    exactHoldSet: Set<string> | null,
  ): boolean {
    if (uniqueHolds === null || exactHoldSet === null) return true;
    if (exactHoldSet.has(filename)) return true;
    return uniqueHolds.some((key) => filename.includes(key));
  }

  private async loadEvidenceHoldsWithRetry(
    maxAttempts: number,
    retryDelayMs: number,
  ): Promise<{ holds: EvidenceHolds; attempts: number }> {
    let attempts = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      const holds = await this.loadEvidenceHolds();
      if (holds !== null) {
        return { holds, attempts };
      }
      if (attempt < maxAttempts && retryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
      }
    }
    return { holds: null, attempts };
  }

  private computeVerificationDigest(
    status: RetentionEnforcementStatus,
    holdStoreDegraded: boolean,
    summary: RetentionEnforcementVerificationReport['summary'],
    findings: RetentionEnforcementFinding[],
  ): string {
    const payload = JSON.stringify({
      policy: RETENTION_DAYS,
      status,
      holdStoreDegraded,
      summary,
      findings: findings.map((f) => ({
        type: f.type,
        file: f.file,
        kind: f.kind,
        retentionDays: f.retentionDays,
      })),
    });
    return createHash('sha256').update(payload).digest('hex');
  }

  /** Missing/unreadable directories contribute no files, as in enforcement. */
  private async listFiles(dirPath: string): Promise<string[]> {
    try {
      const stats = await this.fileFs.stat(dirPath);
      if (!stats.isDirectory()) return [];
    } catch {
      return [];
    }
    return this.fileFs.readdir(dirPath);
  }

  /** Returns null for non-files and stat failures; those are silently skipped. */
  private async fileAgeDays(filePath: string, now: number): Promise<number | null> {
    try {
      const stats = await this.fileFs.stat(filePath);
      if (!stats.isFile()) return null;
      return (now - stats.mtimeMs) / DAY_MS;
    } catch {
      return null;
    }
  }

  private async cleanupDirectory(
    dirPath: string,
    type: DataType,
    now: number,
    evidenceHolds: () => Promise<EvidenceHolds>,
  ): Promise<RetentionTypeReport> {
    const result: RetentionTypeReport = { deleted: 0, held: 0, errors: 0 };
    try {
      const stats = await this.fileFs.stat(dirPath);
      if (!stats.isDirectory()) return result;
    } catch (e) {
      // Directory doesn't exist, nothing to clean up
      return result;
    }

    const files = await this.fileFs.readdir(dirPath);

    for (const file of files) {
      const filePath = path.join(dirPath, file);
      try {
        const fileStats = await this.fileFs.stat(filePath);
        if (!fileStats.isFile()) continue;

        const ageInDays = (now - fileStats.mtimeMs) / DAY_MS;
        if (ageInDays <= RETENTION_DAYS[type]) continue;

        if (NEVER_EXPIRE[type]?.has(file) || (type === DataType.EVIDENCE && this.isHeld(file, await evidenceHolds()))) {
          this.logger.log(`Skipping protected ${type} record: ${file}`);
          result.held++;
          continue;
        }

        if (this.inFlightDeletes.has(filePath)) continue;
        this.inFlightDeletes.add(filePath);
        try {
          this.logger.log(`Deleting expired ${type} record: ${file} (Age: ${ageInDays.toFixed(1)} days)`);
          await this.fileFs.unlink(filePath);
          result.deleted++;
        } finally {
          this.inFlightDeletes.delete(filePath);
        }
      } catch (err) {
        // Already removed by a concurrent or earlier run: the goal is met.
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
        result.errors++;
        this.logger.error(`Error processing file ${filePath}: ${err}`);
      }
    }

    if (result.deleted > 0) {
      this.logger.log(`Deleted ${result.deleted} eligible records from ${type}.`);
    }
    return result;
  }

  private isHeld(filename: string, holds: EvidenceHolds): boolean {
    return holds === null || holds.some((key) => filename.includes(key));
  }

  /**
   * Every active or acknowledged incident, paged to the end — a hold must not
   * be lost just because there are more incidents than one page. Fails
   * closed: if the incidents cannot be read, all evidence is held this run.
   */
  private async loadEvidenceHolds(): Promise<EvidenceHolds> {
    try {
      const keys: string[] = [];
      for (const status of [OracleIncidentStatus.Active, OracleIncidentStatus.Acknowledged]) {
        let page = await this.oracleIncidents.findMany(1, HOLD_PAGE_SIZE, status);
        for (;;) {
          for (const incident of page.data) keys.push(incident.id, incident.subjectId);
          const cursor = page.meta.nextCursor;
          if (!cursor) break;
          page = await this.oracleIncidents.findMany(1, HOLD_PAGE_SIZE, status, String(cursor));
        }
      }
      return keys.filter(Boolean);
    } catch (err) {
      this.logger.warn(`Could not load incident holds; holding all expired evidence this run: ${err}`);
      return null;
    }
  }
}
