# Bond Operations, Error Mappings, and Market Safeguards

- **Contract Error Mappings**: `mapContractErrorToApi()` translates Soroban contract error codes into stable HTTP statuses, machine-readable codes, and `retryable` flags.
- **Reproducible Audit Bundles**: `buildReproducibleBondAuditBundle()` sorts coupon events deterministically and hashes canonical JSON with SHA-256.
- **Safe Pending Subscription Cancellation**: `cancelPendingSubscription()` enforces subscriber authorization, idempotent cancellation, and full principal refund before settlement.
- **Thin Market Price-Impact Limits**: `validateBondMarketPriceImpact()` rejects orders exceeding configured basis-point liquidity impact limits.
