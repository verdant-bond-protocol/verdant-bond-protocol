# Oracle Data Correction Workflow with Compensating Audit Events (#607)

Code: `api/src/oracle/correction-workflow.ts` (pure core), `OracleService.submitHistoricalCorrection / retryCorrectionTrueUp / reverseCorrection`.

Builds on the historical correction endpoint (#461) and fixes four problems that made it unsafe for money:

| #461 behaviour | #607 behaviour |
|---|---|
| Every correction's delta was measured against the **original** report value, so a second correction double-counted the true-up | The delta is measured against the **effective** value (latest correction). The chain is linear: `record[i].original == record[i-1].corrected` |
| The whole delta was posted to a hard-coded **bond 1, period 0** | Explicit `trueUpTargets` (`bondId`, `periodIndex`, `shareBps`, summing to 10,000). The split uses largest-remainder rounding, so the legs sum to the delta exactly |
| An on-chain failure was swallowed and the response still said `reconciled: true` | Each target is a **leg** (`PENDING / APPLIED / FAILED / CANCELLED`). `reconciled` is true only when every leg is applied |
| No retry, no undo; an idempotency key reused with different content returned the old response | Retry of failed legs only, reversal with a compensating record, and `409` on idempotency-key reuse |

## Endpoints

All three need JWT + `manage_incidents` + a signed `oracle_correction` intent.

```
POST /oracle/reports/correction                                   submit (existing route, new optional trueUpTargets)
POST /oracle/reports/:reportId/corrections/:correctionId/retry    retry outstanding legs / attach targets
POST /oracle/reports/:reportId/corrections/:correctionId/reverse  { "reason": "..." }
GET  /oracle/reports/:reportId/corrections                        history (public, unchanged)
```

## Status model

| Status | Meaning | Next step |
|---|---|---|
| `COMPLETED` | All legs applied, or no on-chain true-up owed (`compensateBonds: false` or a zero carbon delta) | none |
| `PENDING_TARGETS` | True-up owed, no targets given; **nothing posted on-chain** | `retry` with `trueUpTargets` |
| `TRUE_UP_PENDING` | At least one leg `PENDING`/`FAILED` | `retry` (up to 5 attempts per leg), or `reverse` |
| `REVERSED` | Superseded by a `REVERSAL` record | none (retry the reversal if its legs failed) |

## Audit trail (compensating events)

| Event | When |
|---|---|
| `oracle.historical_correction` (audit) + `oracle.override` (ledger) | every submit; `before` is the effective value |
| `oracle.correction_true_up_failed` (audit) | any leg fails during submit, retry or reverse; includes `outstandingAmount` and per-leg errors |
| `oracle.correction_reversed` (audit) + `oracle.override` (ledger) | reverse: lists the compensating legs and the cancelled legs |

The history is persisted **before** any on-chain call. If the process dies mid-way, the record survives as `TRUE_UP_PENDING` and can be retried.

## Paths

| Path | Result |
|---|---|
| Normal | correction recorded, legs posted, `reconciled: true` |
| Partial failure | applied legs stay applied, failed legs are recorded, a compensating audit event is emitted, `reconciled: false` |
| Retry | only `PENDING`/`FAILED` legs are resubmitted; applied legs never are, so no double-post. A fully reconciled correction returns `replayed: true`. After 5 attempts: `409 ATTEMPTS_EXHAUSTED` |
| Reverse | effective value restored; `APPLIED` legs negated on-chain; `PENDING`/`FAILED` legs `CANCELLED` |
| Idempotency | same key and same content returns the cached response (`replayed: true`); same key with different content returns `409 IDEMPOTENCY_KEY_REUSED` |
| Concurrency | per-report Redis lock; concurrent work on the same report returns `409 CORRECTION_IN_PROGRESS` (safe to retry) |
| Authorization | route guards plus a service check that an authenticated actor exists (`403`) |

## Edge cases

- Only the **latest** correction of a report can be reversed. A reversal cannot be reversed; submit a new correction instead. Both cases return `409 NOT_REVERSIBLE`.
- Targets are fixed once legs exist (`409 TARGETS_IMMUTABLE`). To re-target, reverse and resubmit.
- A tiny delta across many targets produces zero-amount legs. These are dropped, and the remaining legs still sum to the delta.
- `correctedCarbonSequestered` must now be a non-negative integer string. `-5` and `0x10` used to slip through `BigInt`.

## Financial invariants

`checkCorrectionChain(reportCarbon, history)` verifies:
- chain continuity;
- `corrected - original == carbonDelta` for each record;
- non-cancelled legs sum to the delta for each live correction.

It also reports `appliedTrueUp` (what the chain was actually told) and `scheduledTrueUp` (what it will be told once retries finish). A fully compensated reversal nets to zero. Property tests cover 500 random splits.

## Compatibility and migration

- **Behaviour change:** a submit **without** `trueUpTargets` no longer posts the delta to bond 1. It records `PENDING_TARGETS` and returns `reconciled: false`. Callers that relied on the old behaviour must pass `trueUpTargets: [{ bondId: 1, periodIndex: 0, shareBps: 10000 }]` explicitly, or attach targets via `retry`.
- `trueUpSubmitted` and `bondAdjustments` are kept, now derived from applied legs.
- Pre-#607 history records (no `legs`/`status`) stay readable. They cannot be retried (`409 NOT_RETRYABLE`). Reversing one treats its `bondAdjustments` as applied legs.
- Pre-#607 idempotency cache entries (bare responses) are still honoured for their 24h TTL.
- Rollback: revert the PR. Records written by #607 carry extra fields that the #461 code ignores.
