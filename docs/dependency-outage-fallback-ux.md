# Dependency Outage Fallback & Recovery UX (#654)

## Backend (`api/src/resilience/`)

- `DependencyFallbackService`: Tracks circuit breakers (`CLOSED` -> `OPEN` -> `HALF_OPEN`) and TTL-bounded cached responses.
- `DependencyOutageRecoveryService`: Provides `executeWithOutageMetadata` (returns `degraded`, `stale`, `cachedAt`, `queuedForRetry`, and `strategy`), `getOutageSummary` (`GET /api/v1/resilience/outages`), and single-flight authorized `probeAndRecover` (`POST /api/v1/resilience/outages/:dependency/recover`, requiring `ADMIN` or `ops:recover`).

## Frontend (`frontend/src/app/shared/components/dependency-outage-recovery/`)

- `DependencyOutageRecoveryComponent`: Accessible WCAG 2.1 A/AA banner rendering stale-cache or offline-queue context, single-flight recovery probing, authorization recovery link on `401`/`403`, and post-recovery queue drain.

## Edge Cases & Recovery

- Duplicate concurrent probes collapse onto a single in-flight promise per dependency.
- Probing an already-healthy dependency returns `alreadyHealthy: true` idempotently.
- Manual reset/recovery never clears queued offline mutations automatically; users confirm sync after recovery.
