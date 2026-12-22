# Frontend Stale-Position Detection and Refresh (#778)

## 1. Overview

Investors viewing their bond holdings, open marketplace listings, and claimable carbon credits in the Angular frontend can see outdated balances after background tab suspension, on-chain transaction finality, or wallet switches.

Issue #778 introduces a focused vertical slice consisting of:
- `StalePositionRefreshService` (`frontend/src/app/shared/services/stale-position-refresh.service.ts`) — Angular signal/RxJS state manager for freshness tracking, bounded retries, authorization enforcement, and financial-invariant guards.
- `StalePositionBannerComponent` (`frontend/src/app/shared/components/stale-position-banner/stale-position-banner.component.ts`) — accessible UI banner (`role="status"` / `role="alert"`) for stale, refreshing, error, and unauthorized states.
- Dashboard integration (`frontend/src/app/dashboard/dashboard.component.ts`) — wires live staleness detection on tab visibility return and explicit user refresh into "My Portfolio".

---

## 2. State Machine & Execution Paths

| State | Trigger | UI Behavior |
| --- | --- | --- |
| `idle` | Initial mount or after `onWalletChanged(newWallet)` / `reset()` | No banner; awaits initial load. |
| `fresh` | Valid snapshot committed for the connected wallet | No banner; balances displayed. |
| `stale` | Snapshot age `>= staleThresholdMs` (default `60s`) or explicit `markStale(reason)` | Warning banner (`role="status"`) with one-click **Refresh Positions** action. |
| `refreshing` | `refresh()` in flight (including automatic retry attempts) | Info banner showing active refresh and current retry attempt count. |
| `error` | Non-retryable `4xx` (non-auth), corrupted payload, or exhausted transient retries | Alert banner (`role="alert"`) with **Retry Refresh**; last-known-good snapshot preserved so users do not lose visibility. |
| `unauthorized` | Wallet disconnected, wallet mismatch, missing required auth token, or HTTP `401`/`403` | Alert banner (`role="alert"`); cached positions **immediately cleared** (fail-closed) and retries halted. |

### Retry Policy
- Transient failures (`status === 0`, `429`, `>= 500`) automatically retry up to `maxRetries` (default `3`) with bounded exponential backoff: `min(retryBaseDelayMs * 2^(attempt - 1), retryMaxDelayMs)`.
- Non-retryable client errors (`400`, `404`) and authorization failures (`401`, `403`) never retry.
- Triggering a manual `refresh()` cancels any in-flight HTTP request or pending retry timer (`cancelInFlight()`).

---

## 3. Financial Invariants & Backward Compatibility

1. **Cross-Wallet Isolation**: Switching or disconnecting a wallet (`onWalletChanged`) immediately cancels in-flight requests and clears `snapshot`. Late responses arriving for a prior wallet or mismatched `walletAddress` are discarded.
2. **Monotonic Snapshot Ordering**: If a response carries an older `serverLoadedAt` timestamp than the currently committed snapshot for the same wallet, it is ignored so out-of-order cached responses never revert confirmed balances.
3. **Non-Negative Balance Validation**: Before committing a portfolio snapshot, all `bondsHeld[].balance` and `claimableCredits[].amount` values are validated as non-negative numeric strings/numbers. Corrupted payloads are rejected without overwriting valid state.
4. **Contract Preservation**: Uses the existing `GET /api/portfolio?address=<addr>&force=<bool>` endpoint and `PortfolioResponse` interface with zero backend schema or breaking UI changes.

---

## 4. Edge Cases

1. **Tab Backgrounding / Visibility Return**: `DashboardComponent` listens to `document.visibilitychange` and runs `evaluateStaleness()` when the tab returns to foreground, surfacing a stale warning immediately if TTL elapsed while backgrounded.
2. **Fast Account Switch Mid-Flight**: If the user switches from Wallet A to Wallet B while Wallet A's refresh is pending, `cancelInFlight()` + response-time wallet verification ensures Wallet A's positions are never rendered under Wallet B.
3. **Session Expiration (`401`/`403`) During Refresh**: Immediately clears cached balances so stale private portfolio data is never left on screen after logout or token revocation.
4. **Concurrent Manual Refresh**: Clicking Refresh repeatedly cancels the prior subscription before issuing a new request, preventing duplicate network races.

---

## 5. Recovery and Rollback Runbook

- **Transient Backend/RPC Outage**: After automatic retries exhaust, the banner enters `error` state while preserving the last-known-good snapshot. Once connectivity returns, clicking **Retry Refresh** issues a cache-busted `force=true` request and transitions back to `fresh`.
- **Authorization Failure (`401`/`403`)**: Reconnect Freighter wallet or re-authenticate; once `WalletService.address()` and `AuthService.token()` are restored, call `refresh({ force: true })`.
- **Client State Rollback**: Calling `stalePositionRefreshService.reset()` cancels all active timers/subscriptions and returns the service to a clean `idle` state. Removing `<app-stale-position-banner>` from `DashboardComponent` cleanly reverts the UI without affecting any backend APIs.
