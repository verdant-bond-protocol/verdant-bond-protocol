# Resilience & Operations Hardening (#661–#664)

## 1. Hidden & Archived Record Authorization (#661)
- Module: `api/src/resilience/record-access-policy.ts`
- **Edge cases:** Unauthorized callers querying `hidden` records receive an opaque `404` rather than `403` to prevent record-existence enumeration. `archived` records reject mutations (`409`) and restrict restoration to `admin` (`403` otherwise; `409` if already active on retry).

## 2. Worst-Case Load Budgets (#662)
- Module: `api/src/resilience/resource-budget.ts`
- **Edge cases:** Oversized batches fail fast before allocating work. Only `admin` may override `DEFAULT_RESOURCE_BUDGET` bounds.

## 3. Cancellable Long Operations & Cleanup (#663)
- Module: `api/src/resilience/cancellable-operation.ts`
- **Recovery / cleanup:** Cleanup hooks run in LIFO order on cancellation, timeout, or failure. Cleanup errors are recorded on the `OperationRecord` rather than masking the cancellation outcome. Repeated cancellations are idempotent; only the operation owner or `admin` may cancel.

## 4. Durable Checkpoints Around External Side Effects (#664)
- Module: `api/src/resilience/durable-checkpoint.ts`
- **Recovery / rollback:** Each step transitions `pending -> in_progress -> completed | failed | rolled_back`. Retries resume from the first non-completed step without re-executing committed external side effects. Rollback executes compensating handlers in reverse order and requires `operator` or `admin` authorization.

## Compatibility
All four modules are purely additive under `api/src/resilience/` with no breaking changes to existing contracts or endpoints.
