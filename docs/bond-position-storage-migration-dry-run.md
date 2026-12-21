# Storage Migration Dry-Run for Live Bond Positions (#776)

This document describes the live bond position storage migration dry-run, financial invariants, authorization and retry guarantees, edge cases, and recovery/rollback behavior.

## Overview

`runBondPositionMigrationDryRun` (`api/src/migrations/bond-position-migration-dry-run.ts`) simulates upgrading live `bond-issuer` storage positions (`BondConfig`, `BondState`, `RedemptionPool`, and per-holder `HolderBalance` keys) from `schema_version` `N` to `N + 1` without mutating any state.

It validates checked-in fixtures (`contracts/tests/fixtures/bond_positions.json`) or caller-supplied position snapshots via `POST /api/v1/migrations/bond-positions/dry-run`.

## Financial Invariants Enforced

Every bond position is verified both **before** and **after** the simulated rewrite:

1. **Holder Balance Conservation**: $\sum_{i} \text{holders}[i].\text{balance} = \text{outstanding\_balance}$.
2. **Principal Conservation**: $\text{outstanding\_balance} + \text{redemption\_pool} = \text{total\_subscribed}$.
3. **Non-Negativity**: All principal, redemption pool, and holder balances are non-negative integers.
4. **Key Uniqueness**: No duplicate `key_xdr_hex` entries exist within a bond's holder list.
5. **XDR Payload Integrity**: All XDR hex fields (`config_xdr_hex`, `state_xdr_hex`, `redemption_pool_xdr_hex`, `key_xdr_hex`, `balance_xdr_hex`) are valid even-length hexadecimal strings.

## Paths Covered

- **Normal Path**: Evaluates `partially-subscribed`, `with-redemption-pool`, and `fully-redeemed` live bond positions, returning `dryRunOnly: true`, `ok: true`, exact key rewrite counts, and aggregate principal totals with zero input mutation.
- **Failure Path**: Detects and reports `HOLDER_SUM_MISMATCH`, `PRINCIPAL_CONSERVATION_MISMATCH`, `DUPLICATE_HOLDER_KEY`, `NEGATIVE_VALUE`, `INVALID_XDR_HEX`, `VERSION_SKIP`, `VERSION_REGRESSION`, and `EMPTY_POSITIONS`.
- **Retry / Resumability Path**: Supports cursor-batched evaluation (`batchSize` + `resumeAfterBondId`). Re-running any batch is idempotent and deterministic; summing totals across resumed batches matches a full-set dry-run exactly.
- **Authorization Path**:
  - Endpoint `POST /api/v1/migrations/bond-positions/dry-run` is gated by `JwtAuthGuard` and `AdminGuard`.
  - Dry-run policy checks enforce `governanceApproved` (`GOVERNANCE_APPROVAL_REQUIRED`) and `migrationWindowOpen` (`MIGRATION_WINDOW_REQUIRED`).

## Edge Cases & Recovery / Rollback Behavior

- **Zero-Holder Matured/Redeemed Bonds**: Handled cleanly (`holders: []`, `outstanding_balance: 0`, `redemption_pool === total_subscribed`).
- **Fail-Closed Fixture Loading**: If `bond_positions.json` is missing or invalid, the API returns `503 Service Unavailable` rather than reporting a false positive.
- **Recovery & Rollback**:
  - Because the dry-run is strictly read-only, a failed dry-run requires no rollback.
  - Before executing a live migration, snapshot storage, open the `begin_migration` window, and run idempotent cursor-batched rewrites. On any post-batch invariant mismatch, restore the pre-migration snapshot or run the reverse rewrite before calling `finalize_migration`.

## Contract Preservation

- All existing `MigrationSafetyController` routes and `contracts/tests/fixtures/bond_positions.json` remain unchanged.
- `POST /api/v1/migrations/bond-positions/dry-run` is an additive, read-only admin endpoint.

## Executable Verification

```bash
node scripts/verify-bond-position-migration-dry-run.mjs
```
