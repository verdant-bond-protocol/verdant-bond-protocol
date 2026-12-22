# Secondary-Market Order Expiry and Stale-State Rejection (#609)

## Overview

Secondary-market orders are tracked on-chain in `dex-router` with an explicit `expires_at` timestamp and off-chain in `OrderStateService` (`order:state:<orderId>`) using optimistic concurrency versions.

## Guarantees

1. **Immediate Expiry Enforcement**:
   - `DexService.getOrder` and `DexService.listOrders` recompute effective status from `expiresAt` even when serving cached Redis payloads, preventing stale `Open` listings from leaking past expiry.
   - `DexService.buyBondTokens`, `DexService.cancelOrder`, and `OrderStateService.transitionState` / `markSettled` reject expired orders with `409 Conflict` before invoking the smart contract.
2. **Stale-State Rejection**:
   - Callers may pass `expectedVersion`, `expectedPricePerToken`, and `expectedExpiresAt` in `BuyBondDto` (`POST /marketplace/buy`).
   - Any mismatch against live ledger state or `OrderStateService.version` aborts with `409 Conflict` before consuming a nonce or moving funds.
3. **Terminal State Immutability**:
   - `Filled`, `Cancelled`, and `Expired` states are terminal in `OrderStateService.transitionState`.

## Authorization

- `DELETE /marketplace/orders/:id` (`cancelOrder`) and `POST /marketplace/orders/:id/expire` (`expireOrder`) require `x-wallet-address` matching either the order `seller` or the protocol admin; unauthorized wallets receive `403 Forbidden`.

## Edge Cases, Retry, and Recovery / Rollback

- **Idempotent Expiry Retry**: `OrderStateService.expireOrder` and `DexService.expireOrder` return the existing `Expired` state on retry without duplicating `order.expired` ledger events.
- **Premature Expiry Attempt**: Calling `expireOrder` before `expiresAt` rejects with `400 Bad Request`.
- **On-Chain Settlement Failure Rollback**: If `execute_purchase` fails due to a transient error, `DexService.buyBondTokens` calls `OrderStateService.rollbackAfterSettlementFailure`, reverting `status` to `Open` and `filledAmount` to `'0'` while incrementing `version` and recording `settlement.rolled_back` in `EventLedgerService`.
- **On-Chain Race Reconciliation**: If `execute_purchase` fails with `OrderExpired` or `OrderAlreadyFilled`, `DexService` reconciles `OrderStateService` to the true ledger state (`Expired` or `Filled`) before returning `409 Conflict`.
