# Bond Maturity Preview: Principal and Accrued Coupon Breakdown (#608)

Code: `api/src/bonds/maturity-preview.ts` (pure), `maturity-preview.service.ts` (chain reads).

```
GET /bonds/:id/maturity-preview?holder=G...&amount=100     (JWT)
```

The preview answers "what will I receive, and can I redeem now?" for one holder. It is built from the same on-chain values that `bond-issuer::redeem` and `coupon-engine::claim_credits` use.

| Section | Source | Meaning |
|---|---|---|
| `principal` | `get_holder_balance`, bond `face_value` | `tokens × face_value` in quote-asset minor units, exactly what `redeem` pays. `amount` defaults to the full balance |
| `accruedCoupon` | `claimable_credit_details` | credits already distributed but not yet claimed, itemised per period/report and grouped by `creditType` |
| `pendingCoupons` | `coupon_schedule` + `get_period_info` | periods not yet distributed: `SCHEDULED` (date ahead) or `AWAITING_DISTRIBUTION` (date passed) |
| `redemption` | `get_bond_state`, `get_redemption_pool` | `redeemable` plus blockers |
| `previewHash` | sha256 of the body without `asOf`/`secondsRemaining` | same chain state gives the same hash, which makes previews comparable across retries |

## Financial invariants

- Principal (quote asset) and coupons (carbon/biodiversity credits) are **different units and are never summed**.
- All amounts are bigint integer strings; there is no floating point.
- `sum(byCreditType) == sum(periods) == totalCredits`.
- Coupons are performance-based, so **no future coupon amount is projected**. Pending periods carry no amount.
- Coupon entitlement is independent of redemption. A partial-redemption preview changes `principal` only.

## Redemption blockers

These mirror the contract's `redeem` preconditions:

| Code | When |
|---|---|
| `BOND_DEFAULTED` | bond status `Defaulted` (the default waterfall applies) |
| `NOT_MATURED` | before `maturity_date` |
| `MATURITY_NOT_FINALIZED` | date passed but `mature_bond` has not run (the contract requires status `Matured`) |
| `ZERO_BALANCE` | no tokens; unclaimed coupons are still shown |
| `REDEMPTION_UNDERFUNDED` | `redemption_pool < payout` |
| `PAYOUT_OVERFLOW` | `tokens × face_value` exceeds i128 (redeem in parts) |

## Paths

| Path | Result |
|---|---|
| Normal | full breakdown; mutable state (status, balance, pool, claims, periods) read fresh, immutable terms may come from the bond cache |
| Invalid input | `400`: bad address, non-positive/fractional `amount`, `AMOUNT_EXCEEDS_BALANCE`, schedule over 120 periods (`PREVIEW_TOO_LONG`) |
| Not found | contract errors (e.g. unknown bond) surface immediately, without retry |
| Retry | transient RPC errors (timeout, reset, 429/5xx) are retried up to 3 attempts per read. The endpoint is read-only, so client retries are always safe |
| Ledger unavailable | `503 MATURITY_PREVIEW_UNAVAILABLE` (`retryable: true`). The preview **fails closed**: it never shows zero accrued credits because a read failed |
| Authorization | JWT required. A holder may preview only themselves (`holder` defaults to the caller); `export_bond` (issuer/auditor) or maintainer may preview anyone. Otherwise `403 PREVIEW_FORBIDDEN` |

## Edge cases

- A coupon period that was never opened on-chain reads as `BondNotFound`. It is treated as pending, not as an error.
- The redemption pool is shared. `poolCoversPayout` means this payout fits *now*; concurrent redemptions by other holders can consume it first.
- An active redemption queue (`RedemptionQueueRequired`) is not modelled. `redeem` may still reject when a queue is pending.
- The response is `Cache-Control: no-store`.

## Compatibility and rollback

This is a new read-only route. There are no storage, contract or existing-response changes. Rollback: revert the PR.
