# Performance Budgets for Holder Distributions (#777)

## 1. Overview

Large bond coupon distributions iterate over potentially thousands of holders and submit chunked on-chain `distribute_coupon_batch` transactions. Without explicit performance budgets, degraded Soroban RPC latency, oversized holder sets, or memory spikes during batch encoding can cause unbounded execution times, API worker starvation, or unsafe blind retries.

`HolderDistributionBudgetService` (`api/src/bonds/holder-distribution-budget.service.ts`) introduces a focused, vertical-slice performance budget layer integrated into `BondsService` and `BondsController` without breaking any existing API contracts or Soroban smart-contract interfaces.

---

## 2. Default Budgets & Hard Protocol Safety Caps

| Budget Field | Default Value | Hard Protocol Cap | Purpose |
| --- | --- | --- | --- |
| `maxHoldersPerBatch` | `50` | `100` | Keeps each Soroban `distribute_coupon_batch` call within ledger CPU/instruction limits. |
| `maxHoldersPerRun` | `10,000` | `100,000` | Bounds total holder cardinality processed in a single API invocation. |
| `maxBatchesPerRun` | `200` | `2,000` | Bounds total RPC transaction fan-out per distribution run. |
| `maxBatchDurationMs` | `1,500 ms` | `30,000 ms` | Detects slow RPC or ledger contention on an individual batch. |
| `maxTotalDurationMs` | `15,000 ms` | `120,000 ms` | Caps cumulative wall-clock latency for a full multi-batch run. |
| `maxHeapDeltaBytes` | `50 MB` | `256 MB` | Guards Node.js heap allocation growth against OOM kills. |
| `maxRetriesPerBatch` | `2` | `5` | Bounds automatic retries for transient RPC/network errors. |
| `retryBaseDelayMs` | `25 ms` | `5,000 ms` | Base delay for exponential backoff (`base * 2^(attempt - 1)`). |

---

## 3. Execution Paths

1. **Normal Path**:
   - Pre-flight validation verifies `totalHolders <= maxHoldersPerRun`, `batchSize <= maxHoldersPerBatch`, and estimated batches `<= maxBatchesPerRun`.
   - Each batch is timed and measured for heap growth; telemetry (`batchesExecuted`, `totalRetries`, `totalDurationMs`, `peakHeapDeltaBytes`, `committedCursor`) is recorded per `(bondId, periodIndex)`.
2. **Failure Path**:
   - Pre-flight violations fail immediately with HTTP `503 Service Unavailable` (`DISTRIBUTION_PERFORMANCE_BUDGET_EXCEEDED`) before submitting any on-chain transaction.
   - Mid-run latency, total duration, heap, or batch-count breaches halt subsequent batches immediately and return a structured payload containing `committedCursor`, `remainingHolders`, `violations`, and `recoverable: true`.
   - Non-retryable domain errors (e.g., `BadRequestException` for challenged/rejected oracle reports or `ForbiddenException`) fail immediately on attempt 1 without consuming retry budget.
3. **Retry Path**:
   - Transient failures (`GatewayTimeoutException`, `ServiceUnavailableException`, HTTP 429/5xx, or network timeouts) are retried up to `maxRetriesPerBatch` with exponential backoff, provided the next backoff window does not exceed `maxTotalDurationMs`.
   - Re-invoking `distributeCoupon` for the same `(bondId, periodIndex, reportId)` after a mid-run budget breach automatically resumes from `committedCursor` instead of offset `0`.
   - Re-invoking after a completed run is idempotent and returns the cached result without issuing duplicate on-chain calls.
4. **Authorization Path**:
   - Viewing budgets: `GET /bonds/:id/distribution-budget` (authenticated).
   - Overriding or resetting budgets: `POST /bonds/:id/distribution-budget` and `POST /bonds/:id/distribution-budget/reset` require `JwtAuthGuard`, `PermissionsGuard` (`Permission.DISTRIBUTE_COUPON`), `IntentGuard`, and service-level role enforcement restricting mutations to `Role.MAINTAINER` or `admin`.
   - Unauthorized roles (`investor`, `issuer`, `settlement_manager`, anonymous) are rejected with `403 Forbidden`.
   - Overrides violating hard protocol safety caps or invalid bounds (`<= 0`, `maxBatchDurationMs > maxTotalDurationMs`) are rejected with `400 Bad Request`.
   - Every override, reset, and run-state clear records an immutable entry in the budget audit log.

---

## 4. Financial Invariants & Compatibility

- **No Double-Payouts**: Each batch commits atomically on-chain with a monotonic cursor and per-admin replay nonce. When a batch commits on-chain and triggers a post-batch latency or heap breach, `committedCursor` advances past that batch (`offset + limit`) before throwing so the subsequent resume starts at the first unpaid holder.
- **Exact Holder Coverage**: Across normal execution, transient retries, and mid-run resumes, every holder index in `[0, totalHolders)` is paid at most once and exactly once upon completion.
- **Backward Compatibility**:
  - `HolderDistributionBudgetService` is injected as `@Optional()` into `BondsService` and `BondsController`.
  - Existing request DTOs (`DistributeCouponDto`, `DistributeCouponBatchDto`) and response contracts (`CouponDistributionResponse`, `CouponBatchDistributionResponse`, `CouponBatchStatusResponse`) are 100% unchanged.
  - No database or smart-contract migration is required.

---

## 5. Edge Cases

1. **Zero Holders**: Distributions for bonds with 0 eligible holders complete immediately with `batchesExecuted: 0` and no contract calls.
2. **Batch Commits On-Chain Right Before Latency Breach**: Because the transaction already succeeded on-chain, `committedCursor` advances to `offset + limit` before throwing `DistributionBudgetExceededException`, preventing duplicate payment on retry.
3. **Retry Backoff Exceeding Remaining Total Budget**: Before sleeping for a retry, `executeBatchWithBudget` checks `totalElapsedMs + backoffMs > maxTotalDurationMs` and fails fast rather than hanging past the SLA.
4. **Stalled On-Chain Cursor**: If a contract response returns `cursor <= offset`, execution halts immediately with `ServiceUnavailableException` rather than entering an infinite loop.
5. **Report Change Between Retries**: Run checkpoints are keyed by `(bondId, periodIndex)` and matched against `reportId`. If a challenged report is replaced by a new verified `reportId`, the run starts cleanly rather than reusing stale state from the invalidated report.

---

## 6. Recovery and Rollback Runbook

### Recovering from a Mid-Run Budget Breach (`503 DISTRIBUTION_PERFORMANCE_BUDGET_EXCEEDED`)
1. Inspect the error payload or call `GET /bonds/:id/distribution-budget` and `GET /bonds/:id/coupon-batch-status?periodIndex=<p>` to verify `committedCursor` and `remainingHolders`.
2. Verify Soroban RPC health and API heap utilization.
3. If the breach was caused by transient RPC congestion, simply retry `POST /bonds/:id/coupon` with the same `periodIndex` and `reportId` — the service will resume automatically from `committedCursor`.
4. If the bond legitimately has a larger holder set than the default `maxHoldersPerRun` or requires a wider latency window during peak network load, an authorized `maintainer` or `admin` may apply a temporary per-bond override (bounded by `HARD_PROTOCOL_BUDGET_CAPS`) via `POST /bonds/:id/distribution-budget`.

### Rolling Back a Budget Override
1. Call `POST /bonds/:id/distribution-budget/reset` as `maintainer`/`admin` with a `reason`.
2. Confirm `isOverridden: false` via `GET /bonds/:id/distribution-budget`. The operation is idempotent and immediately restores `DEFAULT_HOLDER_DISTRIBUTION_BUDGET`.

### Manual Checkpoint Reset (After Out-of-Band On-Chain Recovery)
- If an operator completes remaining batches manually via direct `distribute_coupon_batch` calls or CLI tooling, call `clearRunState(actor, bondId, periodIndex, reason)` (maintainer/admin only) after confirming `distributed: true` on-chain via `GET /bonds/:id/coupon-batch-status`.
