/**
 * Release gate for migrations and recovery evidence (#688).
 *
 * `release-readiness.ts` (#514) proves every release migration has a fresh
 * passing dry-run and a written rollback note. A note is a promise; it is not
 * evidence that the rollback works or that the data survives a restore. This
 * module requires, for every migration in a release, proof that:
 *
 *   - a rollback drill was run and came back CLEAN
 *     (RollbackVerificationService, #725), and
 *   - a snapshot restore was verified with no blocking mismatches
 *     (SnapshotRestoreVerificationService),
 *
 * where each piece of evidence is
 *   - the latest of its kind (a later failure supersedes an earlier pass),
 *   - fresh (default 7 days), and
 *   - captured *after* the migration's latest passing dry-run, so it was taken
 *     against the migration code being released, not an earlier revision.
 *
 * Evidence is digest-bound: the stored `reportDigest` is the sha256 of the
 * canonical verifier report, so an auditor can match it to the archived report.
 *
 * Pure: no clock, logger or I/O. `now` is injected.
 */

import { createHash } from 'crypto';
import { stableStringify } from '../audit/audit.canonical';
import type { RollbackVerificationReport } from '../recovery/rollback-verification.service';
import type { RestoreVerificationReport } from '../recovery/snapshot-restore-verification.service';

export type RecoveryEvidenceKind = 'ROLLBACK_DRILL' | 'SNAPSHOT_RESTORE';
export const REQUIRED_EVIDENCE_KINDS: readonly RecoveryEvidenceKind[] = ['ROLLBACK_DRILL', 'SNAPSHOT_RESTORE'];

export type RecoveryEvidenceOutcome = 'PASSED' | 'FAILED';

export interface RecoveryEvidenceInput {
  /** Client-chosen id; resubmitting the same id + content is a no-op (retry-safe). */
  evidenceId: string;
  migrationId: string;
  kind: RecoveryEvidenceKind;
  outcome: RecoveryEvidenceOutcome;
  /** When the drill/restore ran (ISO-8601). */
  capturedAt: string;
  /** sha256 (hex) of the canonical verifier report. */
  reportDigest: string;
  /** Where the full report is archived (IPFS CID, bucket URL, CI artifact). */
  artifactRef?: string;
  summary?: string;
}

export interface RecoveryEvidenceRecord extends RecoveryEvidenceInput {
  submittedBy: string;
  submittedAt: string;
  /** sha256 over the canonical input; detects id reuse with different content. */
  fingerprint: string;
}

export type RecoveryEvidenceCheckName =
  | 'rollback-drill-present'
  | 'rollback-drill-passed'
  | 'rollback-drill-fresh'
  | 'rollback-drill-current'
  | 'snapshot-restore-present'
  | 'snapshot-restore-passed'
  | 'snapshot-restore-fresh'
  | 'snapshot-restore-current';

export interface RecoveryEvidenceCheck {
  name: RecoveryEvidenceCheckName;
  passed: boolean;
  detail?: string;
  evidenceId?: string;
}

export interface MigrationRecoveryEvidence {
  migrationId: string;
  ready: boolean;
  checks: RecoveryEvidenceCheck[];
}

export interface RecoveryEvidenceReport {
  status: 'READY' | 'BLOCKED';
  evaluatedAt: string;
  migrations: MigrationRecoveryEvidence[];
  blockers: string[];
}

export interface RecoveryEvidenceGateInput {
  releaseMigrationIds: string[];
  evidence: RecoveryEvidenceRecord[];
  /** migrationId -> startedAt of its latest *passing* dry-run, when known. */
  latestPassingDryRunAt?: Record<string, string | undefined>;
  now: Date;
  maxEvidenceAgeMs?: number;
}

export const DEFAULT_MAX_EVIDENCE_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Tolerated clock skew between the drill runner and the API. */
export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;

const SHA256_HEX = /^[a-f0-9]{64}$/;
const EVIDENCE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export class RecoveryEvidenceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryEvidenceValidationError';
  }
}

/** Throws RecoveryEvidenceValidationError on malformed input. */
export function validateRecoveryEvidenceInput(input: RecoveryEvidenceInput, now: Date): void {
  if (!input || typeof input !== 'object') throw new RecoveryEvidenceValidationError('evidence body is required');
  if (!EVIDENCE_ID.test(input.evidenceId ?? '')) {
    throw new RecoveryEvidenceValidationError('evidenceId must be 1-128 chars of [A-Za-z0-9._:-]');
  }
  if (!input.migrationId || typeof input.migrationId !== 'string') {
    throw new RecoveryEvidenceValidationError('migrationId is required');
  }
  if (!REQUIRED_EVIDENCE_KINDS.includes(input.kind)) {
    throw new RecoveryEvidenceValidationError(`kind must be one of ${REQUIRED_EVIDENCE_KINDS.join(', ')}`);
  }
  if (input.outcome !== 'PASSED' && input.outcome !== 'FAILED') {
    throw new RecoveryEvidenceValidationError('outcome must be PASSED or FAILED');
  }
  const captured = Date.parse(input.capturedAt ?? '');
  if (!Number.isFinite(captured)) throw new RecoveryEvidenceValidationError('capturedAt must be ISO-8601');
  if (captured - now.getTime() > MAX_FUTURE_SKEW_MS) {
    throw new RecoveryEvidenceValidationError('capturedAt is in the future');
  }
  if (!SHA256_HEX.test(input.reportDigest ?? '')) {
    throw new RecoveryEvidenceValidationError('reportDigest must be a lowercase sha256 hex digest');
  }
}

export function fingerprintEvidence(input: RecoveryEvidenceInput): string {
  return createHash('sha256')
    .update(
      stableStringify({
        evidenceId: input.evidenceId,
        migrationId: input.migrationId,
        kind: input.kind,
        outcome: input.outcome,
        capturedAt: new Date(Date.parse(input.capturedAt)).toISOString(),
        reportDigest: input.reportDigest,
        artifactRef: input.artifactRef ?? null,
        summary: input.summary ?? null,
      }),
    )
    .digest('hex');
}

export function digestReport(report: unknown): string {
  return createHash('sha256').update(stableStringify(report)).digest('hex');
}

/** Builds evidence from a RollbackVerificationService report. Only CLEAN passes. */
export function evidenceFromRollbackReport(
  evidenceId: string,
  migrationId: string,
  report: RollbackVerificationReport,
  artifactRef?: string,
): RecoveryEvidenceInput {
  return {
    evidenceId,
    migrationId,
    kind: 'ROLLBACK_DRILL',
    outcome: report.overallStatus === 'CLEAN' ? 'PASSED' : 'FAILED',
    capturedAt: report.timestamp,
    reportDigest: digestReport(report),
    artifactRef,
    summary: `${report.overallStatus}: ${report.recordsRequiringRepair.length} record(s) requiring repair`,
  };
}

/** Builds evidence from a SnapshotRestoreVerificationService report. Only VERIFIED passes. */
export function evidenceFromRestoreReport(
  evidenceId: string,
  migrationId: string,
  report: RestoreVerificationReport,
  artifactRef?: string,
): RecoveryEvidenceInput {
  return {
    evidenceId,
    migrationId,
    kind: 'SNAPSHOT_RESTORE',
    outcome: report.status === 'VERIFIED' ? 'PASSED' : 'FAILED',
    capturedAt: report.verifiedAt,
    reportDigest: digestReport(report),
    artifactRef,
    summary: `${report.status}: ${report.mismatches.length} mismatch(es), ${report.warnings.length} warning(s)`,
  };
}

const PREFIX: Record<RecoveryEvidenceKind, 'rollback-drill' | 'snapshot-restore'> = {
  ROLLBACK_DRILL: 'rollback-drill',
  SNAPSHOT_RESTORE: 'snapshot-restore',
};

const LABEL: Record<RecoveryEvidenceKind, string> = {
  ROLLBACK_DRILL: 'rollback drill',
  SNAPSHOT_RESTORE: 'snapshot restore verification',
};

function byCapturedAsc(a: RecoveryEvidenceRecord, b: RecoveryEvidenceRecord): number {
  return Date.parse(a.capturedAt) - Date.parse(b.capturedAt) || a.submittedAt.localeCompare(b.submittedAt);
}

function evaluateKind(
  kind: RecoveryEvidenceKind,
  records: RecoveryEvidenceRecord[],
  dryRunAt: string | undefined,
  now: Date,
  maxAgeMs: number,
): RecoveryEvidenceCheck[] {
  const prefix = PREFIX[kind];
  const latest = records.filter((r) => r.kind === kind).sort(byCapturedAsc).pop();
  if (!latest) {
    return [
      {
        name: `${prefix}-present` as RecoveryEvidenceCheckName,
        passed: false,
        detail: `no ${LABEL[kind]} evidence recorded`,
      },
    ];
  }
  const checks: RecoveryEvidenceCheck[] = [
    { name: `${prefix}-present` as RecoveryEvidenceCheckName, passed: true, evidenceId: latest.evidenceId },
  ];
  checks.push(
    latest.outcome === 'PASSED'
      ? { name: `${prefix}-passed` as RecoveryEvidenceCheckName, passed: true, evidenceId: latest.evidenceId }
      : {
          name: `${prefix}-passed` as RecoveryEvidenceCheckName,
          passed: false,
          evidenceId: latest.evidenceId,
          detail: `latest ${LABEL[kind]} failed${latest.summary ? ` (${latest.summary})` : ''}; fix and re-run it`,
        },
  );
  if (latest.outcome !== 'PASSED') return checks;

  const ageMs = now.getTime() - Date.parse(latest.capturedAt);
  checks.push(
    ageMs <= maxAgeMs
      ? { name: `${prefix}-fresh` as RecoveryEvidenceCheckName, passed: true, evidenceId: latest.evidenceId }
      : {
          name: `${prefix}-fresh` as RecoveryEvidenceCheckName,
          passed: false,
          evidenceId: latest.evidenceId,
          detail: `latest passing ${LABEL[kind]} is older than ${Math.round(maxAgeMs / 3_600_000)}h; re-run it`,
        },
  );

  if (dryRunAt !== undefined) {
    const current = Date.parse(latest.capturedAt) >= Date.parse(dryRunAt);
    checks.push(
      current
        ? { name: `${prefix}-current` as RecoveryEvidenceCheckName, passed: true, evidenceId: latest.evidenceId }
        : {
            name: `${prefix}-current` as RecoveryEvidenceCheckName,
            passed: false,
            evidenceId: latest.evidenceId,
            detail: `${LABEL[kind]} predates the latest passing dry-run (${dryRunAt}); it did not exercise the code being released`,
          },
    );
  }
  return checks;
}

export function evaluateRecoveryEvidence(input: RecoveryEvidenceGateInput): RecoveryEvidenceReport {
  const maxAgeMs = input.maxEvidenceAgeMs ?? DEFAULT_MAX_EVIDENCE_AGE_MS;
  const releaseIds = [...new Set(input.releaseMigrationIds)];
  const migrations = releaseIds.map((migrationId): MigrationRecoveryEvidence => {
    const records = input.evidence.filter((e) => e.migrationId === migrationId);
    const dryRunAt = input.latestPassingDryRunAt?.[migrationId];
    const checks = REQUIRED_EVIDENCE_KINDS.flatMap((kind) =>
      evaluateKind(kind, records, dryRunAt, input.now, maxAgeMs),
    );
    return { migrationId, ready: checks.every((c) => c.passed), checks };
  });
  const blockers = migrations.filter((m) => !m.ready).map((m) => m.migrationId);
  return {
    status: blockers.length === 0 ? 'READY' : 'BLOCKED',
    evaluatedAt: input.now.toISOString(),
    migrations,
    blockers,
  };
}
