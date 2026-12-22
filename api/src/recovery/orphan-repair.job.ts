import * as fs from 'fs';
import * as path from 'path';
import { RepairJob } from './repair-tool.interface';
import { RepairJobFactory } from './repair-jobs';

export interface OrphanRepairBond {
  id: string | number;
  status?: string;
}

export interface OrphanRepairHolder {
  id?: string;
  bondId: string | number;
  address: string;
  balance: string;
}

export interface OrphanRepairClaim {
  id: string;
  bondId: string | number;
  address: string;
  amount: string;
}

export interface QuarantinedOrphanHolder extends OrphanRepairHolder {
  reason: 'missing_parent_bond';
  quarantinedAt: string;
}

export interface QuarantinedOrphanClaim extends OrphanRepairClaim {
  reason: 'missing_parent_bond' | 'missing_holder';
  quarantinedAt: string;
}

export interface OrphanRepairSnapshot {
  bonds: OrphanRepairBond[];
  holders: OrphanRepairHolder[];
  claims?: OrphanRepairClaim[];
  quarantinedOrphans?: {
    holders: QuarantinedOrphanHolder[];
    claims: QuarantinedOrphanClaim[];
  };
  lastOrphanRepairAudit?: {
    verified: boolean;
    activeHolderBalanceTotal: string;
    quarantinedHolderBalanceTotal: string;
    activeClaimAmountTotal: string;
    quarantinedClaimAmountTotal: string;
    verifiedAt: string;
  };
}

function bondKey(id: string | number): string {
  return String(id);
}

function holderKey(bondId: string | number, address: string): string {
  return `${bondKey(bondId)}:${address}`;
}

function sumBigInt(values: readonly string[]): bigint {
  let total = 0n;
  for (const v of values) {
    total += BigInt(v);
  }
  return total;
}

/**
 * Resumable, conservation-preserving orphan-repair job (#653).
 *
 * Identifies orphaned holder and claim records referencing missing parent bonds
 * (or missing holders for claims) in a local snapshot, quarantines them with
 * provenance metadata rather than silently deleting value, and verifies
 * post-repair referential integrity and BigInt conservation.
 */
export const orphanRepairJob: RepairJobFactory = (flags): RepairJob => {
  const file = path.resolve(
    String(flags['file'] ?? path.join(process.cwd(), 'data', 'orphan-snapshot.json')),
  );
  const backup = `${file}.repair-backup`;

  const read = (): OrphanRepairSnapshot => {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as OrphanRepairSnapshot;
    if (!parsed || !Array.isArray(parsed.bonds) || !Array.isArray(parsed.holders)) {
      throw new Error('snapshot must contain bonds and holders arrays');
    }
    return parsed;
  };

  const writeAtomic = (snapshot: OrphanRepairSnapshot): void => {
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(snapshot, null, 2));
    fs.renameSync(temp, file);
  };

  const findOrphanHolders = (snapshot: OrphanRepairSnapshot): OrphanRepairHolder[] => {
    const bondIds = new Set(snapshot.bonds.map((b) => bondKey(b.id)));
    return snapshot.holders.filter((h) => !bondIds.has(bondKey(h.bondId)));
  };

  const findOrphanClaims = (snapshot: OrphanRepairSnapshot): OrphanRepairClaim[] => {
    const claims = snapshot.claims ?? [];
    const bondIds = new Set(snapshot.bonds.map((b) => bondKey(b.id)));
    const activeHolders = new Set(snapshot.holders.map((h) => holderKey(h.bondId, h.address)));
    return claims.filter(
      (c) => !bondIds.has(bondKey(c.bondId)) || !activeHolders.has(holderKey(c.bondId, c.address)),
    );
  };

  return {
    id: 'orphans:repair',
    description: `quarantine orphaned holder and claim records in ${file}`,
    steps: [
      {
        id: 'orphans:repair:backup',
        description: 'save atomic before-image snapshot backup',
        inspect: () => {
          const snapshot = read();
          const hasOrphans =
            findOrphanHolders(snapshot).length > 0 || findOrphanClaims(snapshot).length > 0;
          return !hasOrphans || fs.existsSync(backup);
        },
        apply: () => {
          fs.copyFileSync(file, backup);
        },
        rollback: () => {
          if (fs.existsSync(backup)) {
            fs.copyFileSync(backup, file);
          }
        },
      },
      {
        id: 'orphans:repair:quarantine-holders',
        description: 'quarantine holder records referencing missing parent bonds',
        inspect: () => findOrphanHolders(read()).length === 0,
        apply: () => {
          const snapshot = read();
          const bondIds = new Set(snapshot.bonds.map((b) => bondKey(b.id)));
          const kept: OrphanRepairHolder[] = [];
          const newlyQuarantined: QuarantinedOrphanHolder[] = [];
          const nowIso = new Date().toISOString();

          for (const holder of snapshot.holders) {
            if (bondIds.has(bondKey(holder.bondId))) {
              kept.push(holder);
            } else {
              newlyQuarantined.push({
                ...holder,
                reason: 'missing_parent_bond',
                quarantinedAt: nowIso,
              });
            }
          }

          const existingQuarantined = snapshot.quarantinedOrphans?.holders ?? [];
          writeAtomic({
            ...snapshot,
            holders: kept,
            quarantinedOrphans: {
              holders: [...existingQuarantined, ...newlyQuarantined],
              claims: snapshot.quarantinedOrphans?.claims ?? [],
            },
          });
        },
        rollback: () => {
          if (fs.existsSync(backup)) {
            fs.copyFileSync(backup, file);
          }
        },
      },
      {
        id: 'orphans:repair:quarantine-claims',
        description: 'quarantine claim records missing parent bond or active holder',
        inspect: () => findOrphanClaims(read()).length === 0,
        apply: () => {
          const snapshot = read();
          const bondIds = new Set(snapshot.bonds.map((b) => bondKey(b.id)));
          const activeHolders = new Set(
            snapshot.holders.map((h) => holderKey(h.bondId, h.address)),
          );
          const kept: OrphanRepairClaim[] = [];
          const newlyQuarantined: QuarantinedOrphanClaim[] = [];
          const nowIso = new Date().toISOString();

          for (const claim of snapshot.claims ?? []) {
            const missingBond = !bondIds.has(bondKey(claim.bondId));
            const missingHolder = !activeHolders.has(holderKey(claim.bondId, claim.address));
            if (!missingBond && !missingHolder) {
              kept.push(claim);
            } else {
              newlyQuarantined.push({
                ...claim,
                reason: missingBond ? 'missing_parent_bond' : 'missing_holder',
                quarantinedAt: nowIso,
              });
            }
          }

          const existingClaims = snapshot.quarantinedOrphans?.claims ?? [];
          writeAtomic({
            ...snapshot,
            claims: kept,
            quarantinedOrphans: {
              holders: snapshot.quarantinedOrphans?.holders ?? [],
              claims: [...existingClaims, ...newlyQuarantined],
            },
          });
        },
        rollback: () => {
          if (fs.existsSync(backup)) {
            fs.copyFileSync(backup, file);
          }
        },
      },
      {
        id: 'orphans:repair:verify-integrity',
        description: 'verify referential integrity and BigInt conservation post-repair',
        inspect: () => {
          const snapshot = read();
          return (
            findOrphanHolders(snapshot).length === 0 &&
            findOrphanClaims(snapshot).length === 0 &&
            snapshot.lastOrphanRepairAudit?.verified === true
          );
        },
        apply: () => {
          const snapshot = read();
          if (findOrphanHolders(snapshot).length > 0 || findOrphanClaims(snapshot).length > 0) {
            throw new Error('orphaned records remain after quarantine');
          }

          const activeHolderTotal = sumBigInt(snapshot.holders.map((h) => h.balance));
          const quarantinedHolderTotal = sumBigInt(
            (snapshot.quarantinedOrphans?.holders ?? []).map((h) => h.balance),
          );
          const activeClaimTotal = sumBigInt((snapshot.claims ?? []).map((c) => c.amount));
          const quarantinedClaimTotal = sumBigInt(
            (snapshot.quarantinedOrphans?.claims ?? []).map((c) => c.amount),
          );

          if (fs.existsSync(backup)) {
            const baseline = JSON.parse(fs.readFileSync(backup, 'utf8')) as OrphanRepairSnapshot;
            const baselineHolders = sumBigInt(baseline.holders.map((h) => h.balance));
            if (activeHolderTotal + quarantinedHolderTotal !== baselineHolders) {
              throw new Error('holder balance conservation check failed during orphan repair');
            }
          }

          writeAtomic({
            ...snapshot,
            lastOrphanRepairAudit: {
              verified: true,
              activeHolderBalanceTotal: activeHolderTotal.toString(),
              quarantinedHolderBalanceTotal: quarantinedHolderTotal.toString(),
              activeClaimAmountTotal: activeClaimTotal.toString(),
              quarantinedClaimAmountTotal: quarantinedClaimTotal.toString(),
              verifiedAt: new Date().toISOString(),
            },
          });
        },
        rollback: () => {
          if (fs.existsSync(backup)) {
            fs.copyFileSync(backup, file);
          }
        },
      },
    ],
  };
};
