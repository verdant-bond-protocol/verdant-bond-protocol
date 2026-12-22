# Bounded Worker Concurrency with Backpressure (#650)

## Overview

`WorkerService` and `WorkerConcurrencyCoordinator` (`api/src/workers/services/worker-concurrency.ts`,
`api/src/workers/services/worker.service.ts`) bound in-flight job execution and
shed or defer new claims when worker capacity or downstream health degrades.

## Controls & Configuration

| Variable | Default | Description |
|----------|---------|-------------|
| `WORKER_CONCURRENCY` | `1` | Max concurrent jobs per worker (clamped to `1..32`) |
| `WORKER_HIGH_WATERMARK_RATIO` | `0.8` | Utilization threshold for `elevated` pressure |
| `WORKER_FAILURE_THRESHOLD` | `5` | Consecutive failures before cooldown backoff engages |
| `WORKER_BACKOFF_BASE_MS` | `250` | Initial cooldown delay (ms) |
| `WORKER_BACKOFF_MAX_MS` | `10000` | Maximum bounded exponential cooldown delay (ms) |
| `WORKER_TYPE_CONCURRENCY_<TYPE>` | unset | Optional per-`JobType` cap inside `WorkerConcurrencyCoordinator` |
| `WORKER_CONCURRENCY_BACKPRESSURE` | enabled | Set `off` to disable adaptive cooldown/type throttling |

## Execution Paths

1. **Normal Path**: `WorkerService.processNextJob()` claims up to `maxConcurrency`
   slots synchronously before `dequeue()`, tracking `inFlight` and pressure level
   (`normal` / `elevated` / `saturated`).
2. **Failure & Cooldown Backpressure Path**: Consecutive handler/queue failures
   beyond `WORKER_FAILURE_THRESHOLD` engage bounded exponential backoff
   (`backoffUntilMs`), shedding excess claims with `shedCount++` until the
   cooldown elapses.
3. **Retry & Recovery Path**: A single successful completion resets
   `consecutiveFailures` and clears `backoffUntilMs`. `drainAndStop(timeoutMs)`
   marks the worker `draining` (blocking new claims) and waits for active slots
   to finish cleanly.
4. **Authorization Path**: `pauseWorker` / `resumeWorker` on `WorkerService`
   (and `POST /api/v1/jobs/worker/pause` / `resume` on `JobsController`)
   enforce `admin` / `operator` / `settlement_admin` roles and reject
   unauthorized callers with `ForbiddenException`.

## Rollback & Migration

- **Rollback**: Set `WORKER_CONCURRENCY_BACKPRESSURE=off` (or unset
  `WORKER_CONCURRENCY` to revert to `1` job at a time). No Redis or database
  schema migration is required.
- **Backward Compatibility**: `WorkerService.getStats()` retains its `{ inFlight, maxConcurrency }`
  contract, while extended telemetry is exposed via `getBackpressureStats()` and
  `GET /api/v1/jobs/worker/status`.
