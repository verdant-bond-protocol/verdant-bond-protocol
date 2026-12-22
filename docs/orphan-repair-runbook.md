# Resumable Orphan-Repair Command Runbook (#653)

## Overview

The `orphans:repair` repair job (`api/src/recovery/orphan-repair.job.ts`) is registered in `DEFAULT_REPAIR_JOBS` and executed via `RepairRunner` and `repair-cli.ts`.

## Commands

```bash
# 1. Dry-run inspection (requires ops:read or ops:repair)
npm run repair -- plan --job orphans:repair --file data/orphan-snapshot.json --permissions ops:read

# 2. Apply with plan confirmation digest (requires ops:repair)
npm run repair -- apply --job orphans:repair --file data/orphan-snapshot.json --confirm-plan <digest> --permissions ops:repair

# 3. Inspect checkpoint status
npm run repair -- status --run <runId> --permissions ops:read

# 4. Resume an interrupted or partially failed run
npm run repair -- resume --job orphans:repair --run <runId> --file data/orphan-snapshot.json --permissions ops:repair

# 5. Roll back to exact pre-repair snapshot
npm run repair -- rollback --job orphans:repair --run <runId> --file data/orphan-snapshot.json --permissions ops:repair
```

## Steps & Checkpoints

1. `orphans:repair:backup` — Copies snapshot to `<file>.repair-backup` before any mutation.
2. `orphans:repair:quarantine-holders` — Moves holder rows whose `bondId` is absent from `bonds` into `quarantinedOrphans.holders`.
3. `orphans:repair:quarantine-claims` — Moves claim rows missing a parent bond or active holder into `quarantinedOrphans.claims`.
4. `orphans:repair:verify-integrity` — Verifies zero remaining unquarantined orphans and BigInt balance conservation (`active + quarantined == baseline`).

## Edge Cases & Recovery

- **Idempotency**: Re-running or resuming skips already-healthy or already-applied steps without duplicating quarantined items.
- **Authorization**: `ops:read` permits `plan` and `status` only; mutating commands (`apply`, `resume`, `rollback`) exit with `REPAIR_EXIT.REFUSED` (2) unless `ops:repair` is granted.
- **Rollback**: Restores the exact before-image from `<file>.repair-backup` in reverse step order.
