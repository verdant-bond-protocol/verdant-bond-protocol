# Pre-Distribution Reserve Sufficiency Alerting (#613)

## Overview

Before executing scheduled coupon or principal distributions, the Verdant Bond
Protocol evaluates whether available reserves (redemption escrow, liquidity
buffer, and insurance reserves) cover the upcoming distribution obligation.

Implementation:
- `api/src/bonds/pre-distribution-reserve-alert.service.ts` (`PreDistributionReserveAlertService`)
- `api/src/bonds/liability-reserve-alert.service.ts` (`LiabilityReserveAlertService`)
- `api/src/bonds/bonds.controller.ts` (`POST/GET :id/reserve-alert/pre-distribution`, `POST :id/reserve-alert/override`)
- `api/src/bonds/pre-distribution-reserve-alert.service.spec.ts`

## Execution Paths

1. **Normal Path**:
   - `evaluateScheduledDistribution` computes exact `BigInt` shortfall and
     coverage in basis points (`0..10000`).
   - Within the configured `leadTimeSeconds` window (default `86400s` / 24h),
     any deficit triggers or updates an alert via `LiabilityReserveAlertService`
     and emits a `pre-dist-alert-*` notification on the mandatory channel.
   - When reserves are replenished (`availableReserves >= requiredAmount`), the
     active alert auto-resolves and readiness transitions to `READY`.
2. **Failure Path**:
   - Invalid `bondId`, `periodIndex`, `scheduledAt`, `leadTimeSeconds`, or
     negative amounts reject immediately with `BadRequestException`.
   - `assertDistributionReady` fails closed with `NotFoundException` if no
     check ran, or `ConflictException` (`RESERVE_INSUFFICIENT_FOR_DISTRIBUTION`)
     if a deficit remains unapproved.
   - `scanUpcomingDistributions` isolates per-bond validation failures in
     `summary.errors` so one bad schedule never suppresses alerts for others.
3. **Retry Path**:
   - Re-running `evaluateScheduledDistribution` for the same `(bondId, periodIndex)`
     increments `checkAttempts` and idempotently updates the existing alert
     (`retryCount++`) without duplicating active alerts.
   - Severity escalation (`WARNING` -> `CRITICAL_DEFICIT` / `EMERGENCY_INSOLVENCY`)
     supersedes the prior alert and revokes any stale override.
4. **Authorization Path**:
   - `approveDeficitOverride` and `revokeDeficitOverride` require a role in
     `['admin', 'settlement_admin', 'risk_officer']` (`ForbiddenException`
     otherwise).
   - Overrides require the underlying alert to be `ACKNOWLEDGED` first and are
     unconditionally forbidden during `EMERGENCY_INSOLVENCY`.

## Edge Cases & Recovery / Rollback

- **Outside Lead Window**: Deficits detected before `scheduledAt - leadTimeSeconds`
  record sufficiency metrics without triggering premature alarms.
- **Redis Outage**: Readiness state degrades gracefully to the in-memory map
  while preserving all invariants and pre-flight gates.
- **Rollback**: Calling `revokeDeficitOverride` immediately restores
  `BLOCKED_DEFICIT` / `ALERT_WARNING` gating without altering on-chain state.
- **Financial Invariants**:
  - `shortfall = max(0, requiredAmount - availableReserves)`
  - `0 <= coverageBps <= 10000`
  - Existing Soroban contract interfaces are preserved without migration.
