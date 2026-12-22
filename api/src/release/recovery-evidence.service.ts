import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { canManageReleaseGate, ReleaseGateActor } from '../status/release-gate/release-gate.interface';
import {
  evaluateRecoveryEvidence,
  fingerprintEvidence,
  RecoveryEvidenceInput,
  RecoveryEvidenceRecord,
  RecoveryEvidenceReport,
  RecoveryEvidenceValidationError,
  validateRecoveryEvidenceInput,
} from './recovery-evidence';

export interface RecoveryEvidenceSubmitResult {
  record: RecoveryEvidenceRecord;
  /** True when this was an identical resubmission (client retry). */
  replayed: boolean;
}

/** Oldest evidence is evicted beyond this; only the latest per kind matters to the gate. */
export const MAX_RECOVERY_EVIDENCE_RECORDS = 1_000;

/**
 * Append-only store of recovery evidence for the release gate (#688).
 *
 * Evidence is never edited or deleted through the API: a bad drill is
 * superseded by submitting a newer one. In-memory like the readiness history
 * in ReleaseGateService; a restart therefore requires re-submitting evidence,
 * which fails closed (the gate blocks) rather than open.
 */
@Injectable()
export class RecoveryEvidenceService {
  private readonly logger = new Logger(RecoveryEvidenceService.name);
  private readonly records: RecoveryEvidenceRecord[] = [];
  private readonly byId = new Map<string, RecoveryEvidenceRecord>();

  submit(
    actor: ReleaseGateActor | undefined,
    input: RecoveryEvidenceInput,
    now: Date = new Date(),
  ): RecoveryEvidenceSubmitResult {
    if (!canManageReleaseGate(actor)) {
      throw new ForbiddenException('Maintainer or manage_incidents permission required to submit recovery evidence');
    }
    if (!actor?.walletAddress) {
      throw new BadRequestException('A wallet address is required to attribute recovery evidence');
    }
    try {
      validateRecoveryEvidenceInput(input, now);
    } catch (err) {
      if (err instanceof RecoveryEvidenceValidationError) throw new BadRequestException(err.message);
      throw err;
    }

    const fingerprint = fingerprintEvidence(input);
    const existing = this.byId.get(input.evidenceId);
    if (existing) {
      if (existing.fingerprint === fingerprint) {
        return { record: { ...existing }, replayed: true };
      }
      throw new ConflictException(
        `evidenceId "${input.evidenceId}" was already recorded with different content; use a new evidenceId`,
      );
    }

    const record: RecoveryEvidenceRecord = {
      evidenceId: input.evidenceId,
      migrationId: input.migrationId,
      kind: input.kind,
      outcome: input.outcome,
      capturedAt: new Date(Date.parse(input.capturedAt)).toISOString(),
      reportDigest: input.reportDigest,
      ...(input.artifactRef ? { artifactRef: input.artifactRef } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
      submittedBy: actor.walletAddress,
      submittedAt: now.toISOString(),
      fingerprint,
    };
    this.records.push(record);
    this.byId.set(record.evidenceId, record);
    while (this.records.length > MAX_RECOVERY_EVIDENCE_RECORDS) {
      this.byId.delete(this.records.shift()!.evidenceId);
    }
    this.logger.log(
      `Recovery evidence ${record.evidenceId} (${record.kind} ${record.outcome}) for ${record.migrationId} by ${record.submittedBy}`,
    );
    return { record: { ...record }, replayed: false };
  }

  list(actor: ReleaseGateActor | undefined, migrationId?: string): RecoveryEvidenceRecord[] {
    if (!canManageReleaseGate(actor)) {
      throw new ForbiddenException('Maintainer or manage_incidents permission required to view recovery evidence');
    }
    return this.records
      .filter((r) => !migrationId || r.migrationId === migrationId)
      .map((r) => ({ ...r }))
      .reverse();
  }

  /** Internal lookup for the release gate, which enforces its own authorization. */
  get(evidenceId: string): RecoveryEvidenceRecord | undefined {
    const record = this.byId.get(evidenceId);
    return record ? { ...record } : undefined;
  }

  /** Internal evaluation for the release gate, which enforces its own authorization. */
  evaluate(
    releaseMigrationIds: string[],
    latestPassingDryRunAt: Record<string, string | undefined>,
    options: { now?: Date; maxEvidenceAgeMs?: number } = {},
  ): RecoveryEvidenceReport {
    return evaluateRecoveryEvidence({
      releaseMigrationIds,
      evidence: this.records,
      latestPassingDryRunAt,
      now: options.now ?? new Date(),
      maxEvidenceAgeMs: options.maxEvidenceAgeMs,
    });
  }

  /**
   * Load evidence exported from another process (CLI `--recovery-evidence=file`).
   * File contents are untrusted: every entry is re-validated and re-fingerprinted.
   * Returns the number of records added.
   */
  importRecords(entries: Array<RecoveryEvidenceInput & { submittedBy: string; submittedAt?: string }>, now: Date = new Date()): number {
    let added = 0;
    for (const entry of entries) {
      try {
        validateRecoveryEvidenceInput(entry, now);
      } catch (err) {
        throw new BadRequestException(`Invalid evidence "${entry?.evidenceId}": ${(err as Error).message}`);
      }
      if (!entry.submittedBy) {
        throw new BadRequestException(`Evidence "${entry.evidenceId}" has no submittedBy attribution`);
      }
      const fingerprint = fingerprintEvidence(entry);
      const existing = this.byId.get(entry.evidenceId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new ConflictException(`evidenceId "${entry.evidenceId}" conflicts with an existing record`);
        }
        continue;
      }
      const record: RecoveryEvidenceRecord = {
        ...entry,
        capturedAt: new Date(Date.parse(entry.capturedAt)).toISOString(),
        submittedAt: entry.submittedAt ?? now.toISOString(),
        fingerprint,
      };
      this.records.push(record);
      this.byId.set(record.evidenceId, record);
      added++;
    }
    return added;
  }
}
