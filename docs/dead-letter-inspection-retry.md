# Dead-Letter Inspection and Safe Retry Tooling (#656)

## Capabilities

- **Single & Batch Inspection**: `GET /api/admin/dead-letter-queue/:jobId`, `POST /api/admin/dead-letter-queue/:jobId/inspect`, and `POST /api/admin/dead-letter-queue/inspect/batch` inspect dead-letter entries, classify transient vs permanent errors, verify idempotency keys, and redact sensitive fields (`apiKey`, `token`, `secret`, `seed`, `password`, `credential`) while preserving `idempotencyKey`.
- **Dry-Run Retry Preview**: `POST /api/admin/dead-letter-queue/retry/dry-run` (and `dryRun: true` on `retry`) evaluates eligibility without mutating queue state.
- **Safe Retry & Duplicate Guard**: `retryEntries` rejects uninspected/unsafe entries unless `force: true` is supplied, transitions retried entries to `REMEDIATED`, and rejects duplicate retries of already-remediated entries unless `force: true` is passed.
- **Authorization**: Inspection and dry-run require `ADMIN`, `ops:read`, or `ops:repair`; mutating retries require `ADMIN` or `ops:repair`.
