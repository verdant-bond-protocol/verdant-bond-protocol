# Synthetic Monitoring for Critical Journeys

## Scope
`SyntheticJourneyMonitor` (`api/src/ops/synthetic-journey.monitor.ts`) probes the investor subscription journey as a black-box API client:
1. `GET /api/health/ready` (diagnostic)
2. `GET /api/bonds` and select a subscribable bond
3. `GET /api/bonds/:id/detail`
4. `GET /api/bonds/:id/preview-subscribe`
5. optional `POST /api/bonds/:id/subscribe` (non-production only)
6. optional `GET /api/stellar/transactions/:hash` confirmation poll

## Normal path
- Read-only run: readiness + discovery + detail + preview all pass.
- Write run (`--write`, testnet/staging only): subscription returns tx hash and confirmation reaches `SUCCESS`.

## Failure and dependency attribution
- timeout/network/5xx without dependency signal: `api`
- readiness reports redis/soroban/config degradation: matching dependency
- chain read 5xx: `soroban-rpc`
- write/confirm failure: `stellar-network`
- 401/403: `config` (synthetic credentials)
- other 4xx / bad payload / no eligible bond / preview expected failure: `api` or `data`

## Retry and authorization behavior
- Transient failures (timeouts, 408, 429, 5xx, network) retry only when `maxAttempts > 1`; delay uses `retryDelayMs`.
- Never retried: degraded readiness, 401/403 auth failures, other 4xx, data/contract mismatch failures.
- A single `idempotencyKey` is generated per run and reused across subscribe retries to avoid double submission.

## Edge cases
- Readiness is diagnostic; journey continues so report shows user impact.
- Steps after a failed dependent step are not executed.
- Confirmation polling treats `NOT_FOUND` as pending until timeout.
- `--write` is refused on mainnet by runner/config discipline.

## Recovery / rollback
- Alert on exit code 1 / `ok=false`; inspect `blame` and first failed step.
- For `config` auth failures rotate synthetic credentials; no data rollback needed.
- For `stellar-network` submission ambiguity, query transaction hash before re-running write mode.
- For repeated transient failures, increase observability and keep read-only probe running while disabling write probe.
