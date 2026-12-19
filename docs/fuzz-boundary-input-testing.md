# Fuzz and Boundary Input Testing

This repository includes deterministic malformed/boundary tests for critical input
surfaces (StrKey IDs, Soroban i128 minor units, structural limits, and
authorization/retry invariants).

## Coverage

- Primary suite: `api/src/common/utils/boundary-fuzz.spec.ts` (seeded deterministic fuzz).
- Related suites: `api/src/resilience/boundary-properties.spec.ts`,
  `api/src/common/validation/boundary-validation.spec.ts`,
  `api/src/fees/fee-calculation-properties.spec.ts`.

Covered paths:

- **Normal:** valid StrKey and in-range minor-unit values are accepted.
- **Failure:** malformed/truncated/overflow/non-canonical payloads are rejected without throwing.
- **Authorization:** `RiskScoringService` clamps oversized/NaN/non-finite step-up inputs (fail closed).
- **Retry/idempotency:** idempotent scoped scans replay cached outcomes; conflicting reuse is rejected.

## Running

```bash
cd api
npm test -- --runTestsByPath src/common/utils/boundary-fuzz.spec.ts
```

Run the broader boundary set when touching related utilities:

```bash
cd api
npm test -- --runTestsByPath src/common/utils/boundary-fuzz.spec.ts src/resilience/boundary-properties.spec.ts src/common/validation/boundary-validation.spec.ts
```

## Edge cases and recovery

- Deterministic seeds keep failures reproducible (seed appears in test names).
- Fuzz helpers must never throw for malformed inputs; they return `false`/`null`/bounded results.
- If a case fails, reproduce with the same suite, capture the failing seed/input,
  add a regression test, then rerun the suite.

## Rollback / migration

- Test/doc-only change; no runtime migration.
- Safe rollback is reverting this doc and any companion test additions together.
