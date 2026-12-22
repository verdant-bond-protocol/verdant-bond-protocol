# Deterministic Indexer Backfill Checkpoints (#781)

This document describes the hash-chained, deterministic checkpoint mechanism for indexer backfill runs, its financial invariants, authorization and retry behavior, edge cases, and rollback procedure.

## Overview

`DeterministicBackfillCheckpointService` (`api/src/backfill/deterministic-checkpoint.service.ts`) records hash-chained checkpoints over contiguous ledger ranges `[rangeStart, rangeEnd]` for each `indexerId`.

Events within a batch are canonically sorted by `(ledgerSeq, eventId)` and hashed via `stableStringify` + SHA-256 (`eventsDigest`). Each checkpoint links to `previousCheckpointHash` (starting from a 64-zero genesis hash), ensuring that replaying the same ledger history—even if events arrive out of order within a batch—produces identical `checkpointHash` and `cumulativeAmount` values.

## Financial Invariants

1. **No Double-Counting on Retry**: Retrying an already-committed `[rangeStart, rangeEnd]` with an identical `eventsDigest` replays the stored checkpoint (`replayed: true`) without adding `rangeAmountDelta` again.
2. **Cumulative Conservation**: For every checkpoint $k$, $\text{cumulativeAmount}_k = \sum_{i=1}^{k} \text{rangeAmountDelta}_i$.
3. **Strict Monotonicity**: Ledger ranges cannot overlap or regress (`rangeStart > prev.rangeEnd`), and every event's `ledgerSeq` must fall within `[rangeStart, rangeEnd]`.
4. **Integer Precision**: All `amountDelta` and `ledgerSeq` values must be integers.

## Paths Covered

- **Normal Path**: Commits sequential hash-chained checkpoints and verifies chain integrity via `verifyCheckpointChain`.
- **Failure Path**: Rejects overlapping ranges, out-of-range events, duplicate `eventId`s, and detects `HASH_MISMATCH`, `CHAIN_LINK_BROKEN`, `CUMULATIVE_AMOUNT_MISMATCH`, and `NON_MONOTONIC_RANGE`.
- **Retry & Rollback Path**:
  - Identical range retries return `replayed: true`.
  - Conflicting events for an already-committed range throw `409 Conflict`.
  - `rollbackToCheckpoint(indexerId, targetCheckpointHash, actor, actorRoles)` truncates all checkpoints after a verified checkpoint so operators can cleanly re-index from a known-good state.
- **Authorization Path**:
  - `commitCheckpoint` and `rollbackToCheckpoint` require an authenticated actor with `admin` or `indexer_operator` role (`403 Forbidden` otherwise).
  - `verifyCheckpointChain` and `getCheckpoints` are read-only.

## Contract Preservation

- All existing `api/src/backfill/` runner and store files remain unchanged.

## Executable Verification

```bash
node scripts/verify-deterministic-backfill-checkpoints.mjs
```
