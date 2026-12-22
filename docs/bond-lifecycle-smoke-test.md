# Bond lifecycle smoke test: issue to redeem (#784)

Test: `contracts/bond-issuer/src/lifecycle_smoke_test.rs`
(`cargo test -p nbbs-bond-issuer lifecycle_smoke`).

A single scenario drives one tranche through every bond-issuer stage using the
real contract entry points and a real Stellar asset contract for settlement
tokens. No stand-ins.

| Stage | Entry points | Checked |
|---|---|---|
| Issue | `issue_auction` | admin only; nonce replay rejected; one bond created |
| Subscribe | `grant_subscription`, `commit_subscription` | orders escrow `units * face_value` |
| Allocate | `settle_subscription` | 12 units of demand into 10 units of supply: 7 / 3 pro-rata; refunds and treasury proceeds exact; contract escrow 0; one-shot |
| Transfer | `transfer` | balances move, supply unchanged; blocked after maturity |
| Mature | `mature_bond` | rejected before `maturity_date`; admin only; one-shot |
| Fund | `fund_redemption`, `redemption_coverage` | admin only; zero rejected; coverage 0 -> 4000 -> 10000 bps |
| Redeem | `redeem`, `request_redemption`, `process_redemptions` | underfunded / over-balance / stale-nonce rejected atomically; holder authorization; queue replay idempotent |
| Terminal | | every balance 0, `total_subscribed` 0, pool exactly drained, coverage 10000 bps |

After every stage the test checks these invariants:

- the sum of holder balances equals `total_subscribed`, which is `<= total_supply`;
- `redemption_coverage.total_principal_due == total_subscribed * face_value`;
- `shortfall == max(0, principal_due - funded)` and `coverage_bps` is in `[0, 10000]`.

## Failure, retry and recovery paths covered

- **Redemption underfunded.** `redeem` fails with `RedemptionUnderfunded` and
  leaves balance and pool unchanged. Recovery: the admin calls
  `fund_redemption` and the same redemption then succeeds.
- **Settlement before cutoff.** It fails with `AuctionClosed` and changes no
  state.
- **Replays.** A replayed issuance nonce, a stale redemption nonce or a second
  settle / mature call is rejected. Replaying a queued redemption request with
  the same request key returns the same request id and pays once.

## Not covered here

Coupon distribution lives in the separate `coupon-engine` contract. This smoke
test stops at principal redemption. The API off-chain flow has its own mock
smoke suite (`npm run smoke:release`, see `testnet-smoke-suite.md`).
