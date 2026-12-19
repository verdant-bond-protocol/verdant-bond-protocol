# Deployment rollback verification

## Scope
Rollback verification has two executable layers:

- `scripts/verify-rollback.sh` — deployment artifact/config verification (checksums, metadata, authorization gate).
- `api/src/common/services/deployment-verification.service.ts` — deployment step/rollback plan validation (version continuity, authorization, Soroban wasm hash/schema checks, transient probe retry).

## Script checks (`scripts/verify-rollback.sh`)
Modes:
- `snapshot`: record SHA-256 baselines for rollback-critical artifacts.
- `verify`: compare current artifacts against baselines and validate metadata/state markers.
- `check`: run `snapshot` then `verify`.

Normal path:
- Baseline checksums are captured in `SNAPSHOT_DIR` (default `./.rollback-snapshots`).
- Verification passes when artifact checksums match and required metadata/state checks pass.

Failure path:
- Missing artifact during verification, checksum mismatch, missing/invalid metadata fields, or missing required config markers exits non-zero.

Retry path:
- Transient verification failures are retried up to `MAX_RETRIES` (default `2`) with `RETRY_DELAY_SECS` delay.
- If retries are exhausted, the script exits non-zero with the failing check label.

Authorization path:
- When `DEPLOY_METADATA_FILE` is provided, `ROLLBACK_AUTHORIZED_BY` must be set and must match metadata `authorizedBy`.
- Metadata must include `version`, `rollbackTo`, and `authorizedBy`.

## Edge cases and recovery
- **Missing baseline snapshot:** verification warns and skips that artifact (take a snapshot before promotion to enforce strict checks).
- **Missing wasm artifact in dev builds:** snapshot records available artifacts and warns for missing optional targets.
- **Checksum mismatch after rollback:** treat as rollback drift; restore the expected artifact version, then rerun `verify`.
- **Metadata/operator mismatch:** do not proceed; fix authorization metadata or use the approved operator identity.
- **Transient filesystem/read issues:** rerun with bounded retries (`MAX_RETRIES`, `RETRY_DELAY_SECS`); escalate if still failing.

## Rollback behavior
1. Capture baseline before promotion (`snapshot`/`check`).
2. On failed deployment, restore previous artifacts/version.
3. Run `verify` with deployment metadata and authorized operator.
4. Only mark rollback complete when verification passes.

## Executable verification
- `node --experimental-strip-types scripts/verify-rollback.mjs` (or `node scripts/verify-rollback.mjs` on Node versions that support the script syntax) exercises normal/failure/retry/authorization paths with temporary fixtures.
