# Schema Migration Compatibility Matrix and Fixtures (#651)

This document describes the schema migration compatibility matrix, fixture catalog, automated verification, edge cases, and recovery/rollback behavior for Verdant Bond Protocol.

## Overview

The compatibility matrix (`api/testdata/schema-migration-matrix/matrix-manifest.json`) pairs version-transition fixtures with expected compatibility verdicts and violation codes. It builds directly on top of `checkStorageMigrationCompatibility` (`api/src/migrations/storage-schema-compat.ts`) without altering any existing storage or API contracts.

### Matrix Coverage

| Fixture ID | Category | Transition | Expected Compatible | Expected Violation Codes | Retry Safe | Governance Auth |
| --- | --- | --- | --- | --- | --- | --- |
| `v1-to-v1-additive` | `normal` | `v1 -> v1` additive key | `true` | `[]` | Yes | No |
| `v1-to-v2-breaking-planned` | `normal` | `v1 -> v2` planned rewrite | `true` | `[]` | Yes | Yes |
| `v1-to-v2-breaking-unplanned` | `failure` | `v1 -> v2` unplanned removal | `false` | `BREAKING_CHANGE_WITHOUT_VERSION_BUMP`, `UNPLANNED_BREAKING_CHANGE` | No | Yes |
| `v1-to-v3-version-skip` | `failure` | `v1 -> v3` version skip | `false` | `VERSION_SKIP`, `UNPLANNED_BREAKING_CHANGE` | No | Yes |
| `v2-to-v1-version-regression` | `failure` | `v2 -> v1` version regression | `false` | `VERSION_REGRESSION` | No | Yes |
| `v1-to-v2-inflight-retired` | `failure` | `v1 -> v2` retire in-flight key | `false` | `IN_FLIGHT_STATE_RETIRED` | No | Yes |
| `v1-to-v2-non-idempotent-retry` | `retry` | `v1 -> v2` non-idempotent/resumable | `false` | `NON_IDEMPOTENT_STEP`, `NON_RESUMABLE_STEP` | No | Yes |
| `v1-to-v2-ungated-auth` | `authorization` | `v1 -> v2` ungated step | `false` | `UNGATED_STEP` | Yes | Yes |

## API Endpoint

`GET /api/v1/migrations/compatibility-matrix`

- **Authorization**: Admin-only (`JwtAuthGuard` + `AdminGuard` at `MigrationSafetyController` class level).
- **Query Parameters**:
  - `category` (optional): `normal` | `failure` | `retry` | `authorization`
  - `fromVersion` (optional): positive integer
  - `toVersion` (optional): positive integer
- **Failure Mode**: Fails closed with `400 Bad Request` on invalid filters and `503 Service Unavailable` if the manifest or fixture files cannot be read or parsed.

## Edge Cases

1. **Manifest / Fixture Drift**: If a fixture's actual compatibility result or violation codes diverge from `matrix-manifest.json`, `evaluateSchemaMigrationMatrix` marks `passed: false` and lists exact mismatches.
2. **Missing or Malformed Fixtures**: `loadSchemaMigrationMatrix` throws immediately on missing manifest, duplicate entry IDs, missing fixture files, or invalid JSON.
3. **Version Skips & Regressions**: Skipping a schema version (`v1 -> v3`) or regressing (`v2 -> v1`) is rejected unconditionally.
4. **In-Flight Investor State**: Keys holding live investor or protocol state (e.g. `HolderBalance`) can never be retired and must be rewritten inside a `begin_migration`/`finalize_migration` window.

## Recovery and Rollback Behavior

- **Pre-Apply Gate Failure**: All `failure`, `retry`, and `authorization` violations block before any state mutation occurs. No rollback is required.
- **Partial Failure During Apply (Retry Path)**: Only steps marked `idempotent: true` (and `resumable: true` with a persisted cursor for keyed families) are permitted. On transient failure, operators resume the migration from the last persisted cursor without duplicating or corrupting state.
- **Rollback Strategy**:
  - Additive changes (`v1 -> v1`): No-op rollback; older readers ignore new keys.
  - Breaking planned changes (`v1 -> v2`): Restore the pre-migration snapshot or execute the documented reverse rewrite before calling `finalize_migration`. Never deploy a lower `SCHEMA_VERSION` binary directly over migrated state (`VERSION_REGRESSION`).

## Contract Preservation

- All existing `MigrationSafetyController` endpoints (`/dry-run`, `/apply`, `/history`, `/registered`, `/release-readiness`, `/storage-schema/compatibility`) and `checkStorageMigrationCompatibility` signatures remain unchanged.
- `GET /api/v1/migrations/compatibility-matrix` is strictly additive and read-only.

## Executable Verification

Run the standalone verification script from the repository root:

```bash
node scripts/verify-schema-migration-matrix.mjs
```

Or run the Jest test suite directly:

```bash
cd api
npx jest src/migrations/schema-migration-matrix.spec.ts src/migrations/storage-schema-compat.spec.ts --no-coverage
```
