# Privacy-safe field-authorized exports

## Scope
`PrivacyExportService` (`api/src/common/services/privacy-export.service.ts`) exports project records with field-level authorization.

## Behavior
- **Authorization:** viewer address is required; missing viewer is rejected (`ForbiddenException`).
- **Normal (owner):** returns public fields plus owner-only fields (`ownerAddress`, `metadataIpfsHash`, `createdAt`).
- **Normal (authorized non-owner):** returns only public non-sensitive fields.
- **Failure:** missing/invalid auth context is denied; no sensitive fields leaked in error path.
- **Retry:** safe to retry read/export; operation is idempotent and side-effect free.

## Edge cases / recovery
- Unknown viewer is treated as non-owner (least privilege).
- Owner-only fields are omitted by construction, not post-filtered from serialized secret blobs.
- Rollback: revert to previous export policy by restoring service + spec; no data migration required.

## Verification
- Static spec coverage in `api/src/common/services/privacy-export.service.spec.ts` (owner vs non-owner, unauthorized missing viewer).
- No tests/builds executed by this run.
