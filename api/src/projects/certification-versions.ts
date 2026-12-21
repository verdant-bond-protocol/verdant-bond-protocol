import { BadRequestException, ConflictException } from '@nestjs/common';

/**
 * Project certification versioning and rollback (#763).
 *
 * History is append-only. Each change produces a new version that records the
 * full CID set in effect. A rollback never rewrites history: it appends a new
 * version whose CIDs copy an earlier target version and records `rolledBackFrom`.
 */

export interface CertificationVersion {
  version: number;
  cids: string[];
  createdAt: number;
  notes?: string;
  rolledBackFrom?: number;
}

export function currentCertificationVersion(history: CertificationVersion[]): CertificationVersion | undefined {
  return history.length === 0 ? undefined : history[history.length - 1];
}

function normalizeCids(cids: string[]): string[] {
  const unique = Array.from(new Set(cids.map((c) => c.trim()).filter((c) => c.length > 0)));
  if (unique.length === 0) {
    throw new BadRequestException({ code: 'CERTIFICATION_CIDS_EMPTY', message: 'at least one CID is required' });
  }
  return unique;
}

/**
 * Appends a version with `cids` merged into the current set. When
 * `expectedVersion` is supplied and differs from the current version, the
 * append is refused with 409 so concurrent writers do not silently overwrite.
 */
export function appendCertificationVersion(
  history: CertificationVersion[],
  cids: string[],
  now: number,
  options: { expectedVersion?: number; notes?: string } = {},
): CertificationVersion[] {
  const current = currentCertificationVersion(history);
  const currentNumber = current?.version ?? 0;
  if (options.expectedVersion !== undefined && options.expectedVersion !== currentNumber) {
    throw new ConflictException({
      code: 'CERTIFICATION_VERSION_CONFLICT',
      message: `expected version ${options.expectedVersion}, found ${currentNumber}`,
    });
  }
  const merged = normalizeCids([...(current?.cids ?? []), ...cids]);
  const next: CertificationVersion = {
    version: currentNumber + 1,
    cids: merged,
    createdAt: now,
    ...(options.notes ? { notes: options.notes } : {}),
  };
  return [...history, next];
}

/**
 * Rolls back to `targetVersion` by appending a new version that copies its CIDs.
 * History is never truncated, so the rollback itself is auditable.
 */
export function rollbackCertificationVersion(
  history: CertificationVersion[],
  targetVersion: number,
  now: number,
  options: { expectedVersion?: number; notes?: string } = {},
): CertificationVersion[] {
  const current = currentCertificationVersion(history);
  const currentNumber = current?.version ?? 0;
  if (options.expectedVersion !== undefined && options.expectedVersion !== currentNumber) {
    throw new ConflictException({
      code: 'CERTIFICATION_VERSION_CONFLICT',
      message: `expected version ${options.expectedVersion}, found ${currentNumber}`,
    });
  }
  const target = history.find((v) => v.version === targetVersion);
  if (!target) {
    throw new BadRequestException({
      code: 'CERTIFICATION_VERSION_NOT_FOUND',
      message: `version ${targetVersion} does not exist`,
    });
  }
  if (targetVersion === currentNumber) {
    throw new BadRequestException({
      code: 'CERTIFICATION_ROLLBACK_NOOP',
      message: 'target version is already current',
    });
  }
  const next: CertificationVersion = {
    version: currentNumber + 1,
    cids: [...target.cids],
    createdAt: now,
    rolledBackFrom: currentNumber,
    notes: options.notes ?? `rollback to version ${targetVersion}`,
  };
  return [...history, next];
}
