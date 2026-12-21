import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { findRepoRoot } from './storage-schema-compat';

/**
 * Storage migration dry-run for live bond positions (#776).
 *
 * Simulates a schema upgrade over live bond-issuer positions (config, state,
 * redemption pool, and per-holder balances) without mutating any state,
 * verifying financial invariants before and after the simulated rewrite:
 *
 *   1. sum(holders[i].balance) === outstanding_balance
 *   2. outstanding_balance + redemption_pool === total_subscribed
 *   3. All balances, pools, and totals are non-negative integers
 *   4. No duplicate holder keys within a bond
 *   5. All XDR hex fields are valid even-length hex strings
 */

const HEX_RE = /^[0-9a-fA-F]+$/;

export const HolderPositionSchema = z.object({
  key_xdr_hex: z.string().min(2),
  balance: z.number().int(),
  balance_xdr_hex: z.string().min(2),
});

export const LiveBondPositionSchema = z.object({
  scenario: z.string().min(1),
  schema_version: z.number().int().positive(),
  bond_id: z.number().int().positive(),
  config_xdr_hex: z.string().min(2),
  state_xdr_hex: z.string().min(2),
  total_subscribed: z.number().int(),
  outstanding_balance: z.number().int(),
  redemption_pool: z.number().int(),
  redemption_pool_xdr_hex: z.string().min(2),
  holders: z.array(HolderPositionSchema),
  invariant_holds: z.boolean().optional(),
});

export type HolderPosition = z.infer<typeof HolderPositionSchema>;
export type LiveBondPosition = z.infer<typeof LiveBondPositionSchema>;

export type BondDryRunViolationCode =
  | 'EMPTY_POSITIONS'
  | 'VERSION_SKIP'
  | 'VERSION_REGRESSION'
  | 'NEGATIVE_VALUE'
  | 'INVALID_XDR_HEX'
  | 'DUPLICATE_HOLDER_KEY'
  | 'HOLDER_SUM_MISMATCH'
  | 'PRINCIPAL_CONSERVATION_MISMATCH'
  | 'GOVERNANCE_APPROVAL_REQUIRED'
  | 'MIGRATION_WINDOW_REQUIRED';

export interface BondDryRunViolation {
  code: BondDryRunViolationCode;
  bondId?: number;
  scenario?: string;
  message: string;
}

export interface BondPositionDryRunOptions {
  /** Target schema version (defaults to first position's schema_version + 1). */
  targetVersion?: number;
  /** Optional cursor batch size for resumable dry-run evaluation. */
  batchSize?: number;
  /** Optional bond_id cursor to resume after (exclusive). */
  resumeAfterBondId?: number;
  /** Whether governance timelock approval is present for the migration. */
  governanceApproved?: boolean;
  /** Whether the begin_migration/finalize_migration window is open. */
  migrationWindowOpen?: boolean;
}

export interface BondPositionDryRunItem {
  bondId: number;
  scenario: string;
  fromVersion: number;
  toVersion: number;
  holderCount: number;
  keysToRewrite: number;
  totalSubscribed: number;
  outstandingBalance: number;
  redemptionPool: number;
  preInvariantHolds: boolean;
  postInvariantHolds: boolean;
  ok: boolean;
  violations: BondDryRunViolation[];
}

export interface BondPositionMigrationDryRunReport {
  dryRunOnly: true;
  ok: boolean;
  targetVersion: number;
  totalBondsEvaluated: number;
  totalHoldersEvaluated: number;
  totalKeysToRewrite: number;
  aggregateSubscribed: number;
  aggregateOutstanding: number;
  aggregateRedemptionPool: number;
  nextCursorBondId: number | null;
  hasMore: boolean;
  governanceApproved: boolean;
  migrationWindowOpen: boolean;
  violations: BondDryRunViolation[];
  bonds: BondPositionDryRunItem[];
  rollbackNotes: string;
}

function isValidHex(value: string): boolean {
  return value.length >= 2 && value.length % 2 === 0 && HEX_RE.test(value);
}

export function loadLiveBondPositionFixtures(repoRoot = findRepoRoot()): LiveBondPosition[] {
  const fixturePath = path.join(repoRoot, 'contracts', 'tests', 'fixtures', 'bond_positions.json');
  if (!fs.existsSync(fixturePath)) {
    throw new Error(`bond positions fixture not found: ${fixturePath}`);
  }
  const raw = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
  const parsed = z.array(LiveBondPositionSchema).safeParse(raw);
  if (!parsed.success) {
    throw new Error(`invalid bond_positions.json schema: ${parsed.error.message}`);
  }
  return parsed.data;
}

export function runBondPositionMigrationDryRun(
  positions: readonly LiveBondPosition[],
  options: BondPositionDryRunOptions = {},
): BondPositionMigrationDryRunReport {
  const governanceApproved = options.governanceApproved ?? true;
  const migrationWindowOpen = options.migrationWindowOpen ?? true;
  const rollbackNotes =
    'Dry-run mutates no state. For live apply: snapshot storage before begin_migration, execute idempotent cursor-batched rewrites, and restore snapshot or reverse-rewrite before finalize_migration on any invariant mismatch.';

  if (positions.length === 0) {
    const violation: BondDryRunViolation = {
      code: 'EMPTY_POSITIONS',
      message: 'no live bond positions provided for migration dry-run',
    };
    return {
      dryRunOnly: true,
      ok: false,
      targetVersion: options.targetVersion ?? 2,
      totalBondsEvaluated: 0,
      totalHoldersEvaluated: 0,
      totalKeysToRewrite: 0,
      aggregateSubscribed: 0,
      aggregateOutstanding: 0,
      aggregateRedemptionPool: 0,
      nextCursorBondId: null,
      hasMore: false,
      governanceApproved,
      migrationWindowOpen,
      violations: [violation],
      bonds: [],
      rollbackNotes,
    };
  }

  const sorted = [...positions].sort((a, b) => a.bond_id - b.bond_id);
  const targetVersion = options.targetVersion ?? sorted[0].schema_version + 1;

  const afterCursor =
    options.resumeAfterBondId !== undefined
      ? sorted.filter((p) => p.bond_id > options.resumeAfterBondId!)
      : sorted;

  const batch =
    options.batchSize !== undefined ? afterCursor.slice(0, options.batchSize) : afterCursor;
  const hasMore = batch.length < afterCursor.length;
  const nextCursorBondId = batch.length > 0 ? batch[batch.length - 1].bond_id : null;

  const globalViolations: BondDryRunViolation[] = [];
  if (!governanceApproved) {
    globalViolations.push({
      code: 'GOVERNANCE_APPROVAL_REQUIRED',
      message: 'live bond position migration requires governance timelock approval',
    });
  }
  if (!migrationWindowOpen) {
    globalViolations.push({
      code: 'MIGRATION_WINDOW_REQUIRED',
      message: 'live bond position migration must execute inside begin_migration/finalize_migration window',
    });
  }

  let totalHoldersEvaluated = 0;
  let totalKeysToRewrite = 0;
  let aggregateSubscribed = 0;
  let aggregateOutstanding = 0;
  let aggregateRedemptionPool = 0;

  const bonds: BondPositionDryRunItem[] = batch.map((pos) => {
    const violations: BondDryRunViolation[] = [];

    // 1. Version transition check
    if (targetVersion <= pos.schema_version) {
      violations.push({
        code: 'VERSION_REGRESSION',
        bondId: pos.bond_id,
        scenario: pos.scenario,
        message: `bond ${pos.bond_id} targetVersion ${targetVersion} must be greater than current schema_version ${pos.schema_version}`,
      });
    } else if (targetVersion > pos.schema_version + 1) {
      violations.push({
        code: 'VERSION_SKIP',
        bondId: pos.bond_id,
        scenario: pos.scenario,
        message: `bond ${pos.bond_id} cannot skip from schema_version ${pos.schema_version} to ${targetVersion}`,
      });
    }

    // 2. Non-negative financial values
    if (pos.total_subscribed < 0 || pos.outstanding_balance < 0 || pos.redemption_pool < 0) {
      violations.push({
        code: 'NEGATIVE_VALUE',
        bondId: pos.bond_id,
        scenario: pos.scenario,
        message: `bond ${pos.bond_id} has negative principal or pool value`,
      });
    }

    // 3. XDR hex integrity
    if (
      !isValidHex(pos.config_xdr_hex) ||
      !isValidHex(pos.state_xdr_hex) ||
      !isValidHex(pos.redemption_pool_xdr_hex)
    ) {
      violations.push({
        code: 'INVALID_XDR_HEX',
        bondId: pos.bond_id,
        scenario: pos.scenario,
        message: `bond ${pos.bond_id} contains malformed XDR hex payload`,
      });
    }

    // 4. Holder-level checks & simulated rewrite
    const seenKeys = new Set<string>();
    let holderSum = 0;
    let simulatedPostHolderSum = 0;

    for (const holder of pos.holders) {
      if (holder.balance < 0) {
        violations.push({
          code: 'NEGATIVE_VALUE',
          bondId: pos.bond_id,
          scenario: pos.scenario,
          message: `bond ${pos.bond_id} holder has negative balance (${holder.balance})`,
        });
      }
      if (!isValidHex(holder.key_xdr_hex) || !isValidHex(holder.balance_xdr_hex)) {
        violations.push({
          code: 'INVALID_XDR_HEX',
          bondId: pos.bond_id,
          scenario: pos.scenario,
          message: `bond ${pos.bond_id} holder has malformed XDR hex`,
        });
      }
      if (seenKeys.has(holder.key_xdr_hex)) {
        violations.push({
          code: 'DUPLICATE_HOLDER_KEY',
          bondId: pos.bond_id,
          scenario: pos.scenario,
          message: `bond ${pos.bond_id} contains duplicate holder key ${holder.key_xdr_hex}`,
        });
      }
      seenKeys.add(holder.key_xdr_hex);
      holderSum += holder.balance;
      // Simulated vN -> vN+1 balance preservation (identity under lossless rewrite)
      simulatedPostHolderSum += holder.balance;
    }

    // 5. Financial invariants (pre and post)
    const preHolderMatch = holderSum === pos.outstanding_balance;
    const prePrincipalMatch = pos.outstanding_balance + pos.redemption_pool === pos.total_subscribed;
    const preInvariantHolds = preHolderMatch && prePrincipalMatch;

    if (!preHolderMatch) {
      violations.push({
        code: 'HOLDER_SUM_MISMATCH',
        bondId: pos.bond_id,
        scenario: pos.scenario,
        message: `bond ${pos.bond_id} sum(holders)=${holderSum} != outstanding_balance=${pos.outstanding_balance}`,
      });
    }
    if (!prePrincipalMatch) {
      violations.push({
        code: 'PRINCIPAL_CONSERVATION_MISMATCH',
        bondId: pos.bond_id,
        scenario: pos.scenario,
        message: `bond ${pos.bond_id} outstanding(${pos.outstanding_balance}) + redemption_pool(${pos.redemption_pool}) != total_subscribed(${pos.total_subscribed})`,
      });
    }

    const postInvariantHolds =
      simulatedPostHolderSum === pos.outstanding_balance &&
      pos.outstanding_balance + pos.redemption_pool === pos.total_subscribed;

    // 3 bond-level keys (BondConfig, BondState, RedemptionPool) + 1 per holder
    const keysToRewrite = 3 + pos.holders.length;
    totalHoldersEvaluated += pos.holders.length;
    totalKeysToRewrite += keysToRewrite;
    aggregateSubscribed += pos.total_subscribed;
    aggregateOutstanding += pos.outstanding_balance;
    aggregateRedemptionPool += pos.redemption_pool;

    return {
      bondId: pos.bond_id,
      scenario: pos.scenario,
      fromVersion: pos.schema_version,
      toVersion: targetVersion,
      holderCount: pos.holders.length,
      keysToRewrite,
      totalSubscribed: pos.total_subscribed,
      outstandingBalance: pos.outstanding_balance,
      redemptionPool: pos.redemption_pool,
      preInvariantHolds,
      postInvariantHolds,
      ok: violations.length === 0,
      violations,
    };
  });

  const allViolations = [...globalViolations, ...bonds.flatMap((b) => b.violations)];

  return {
    dryRunOnly: true,
    ok: allViolations.length === 0,
    targetVersion,
    totalBondsEvaluated: bonds.length,
    totalHoldersEvaluated,
    totalKeysToRewrite,
    aggregateSubscribed,
    aggregateOutstanding,
    aggregateRedemptionPool,
    nextCursorBondId,
    hasMore,
    governanceApproved,
    migrationWindowOpen,
    violations: allViolations,
    bonds,
    rollbackNotes,
  };
}
