# Release Gate: Migrations and Recovery Evidence (#688)

Code: `api/src/release/recovery-evidence.ts` (pure gate), `recovery-evidence.service.ts` (evidence store), wired into `ReleaseGateService.evaluateReadinessGate` (#737).

The readiness gate already blocks a release unless every migration has a fresh passing dry-run, post-checks and a written rollback note (#514). A rollback *note* is a promise. This gate adds proof that recovery works. For **every migration in the release**, the latest evidence of each kind must exist:

| Evidence | Source | Passes when |
|---|---|---|
| `ROLLBACK_DRILL` | `RollbackVerificationService` (#725) | `overallStatus === 'CLEAN'` |
| `SNAPSHOT_RESTORE` | `SnapshotRestoreVerificationService` | `status === 'VERIFIED'` |

Each kind is checked for:
- **present:** at least one record for the migration;
- **passed:** the *latest* record (by `capturedAt`) passed, so a later failure supersedes an earlier pass;
- **fresh:** captured within 7 days (`maxEvidenceAgeMs` overrides this);
- **current:** captured *after* the migration's latest passing dry-run. A new dry-run means the migration code may have changed, so old drills no longer count.

Any failure adds the blocking check `recovery:evidence` (category `recovery_evidence`), and the decision is `NO_GO`. An authorized, time-boxed bypass (#737) still yields `GO_WITH_BYPASS`. Once evidence passes, the rollback plan gains a last-resort step per migration, after the reverse-order migration rollbacks: *restore the verified snapshot (evidence id, artifact, digest)*.

The same evaluation also adds the `events:schema-drift` check (#541).

## Submitting evidence

Produce the reports with the existing tools after the migration's latest dry-run: the rollback drill via `POST /api/v1/recovery/rollback/verify`, and the snapshot restore check via `npm run verify:snapshot-restore`. Then record each one:

```http
POST /status/release-gate/recovery-evidence      (JWT + manage_incidents)
{
  "evidenceId": "mig-001-rollback-2026-12-20",
  "migrationId": "mig-001",
  "kind": "ROLLBACK_DRILL",
  "outcome": "PASSED",
  "capturedAt": "2026-12-20T10:00:00Z",
  "reportDigest": "<sha256 hex of the canonical verifier report>",
  "artifactRef": "ipfs://bafy... | s3://... | CI artifact URL"
}
GET  /status/release-gate/recovery-evidence?migrationId=mig-001
```

`evidenceFromRollbackReport` / `evidenceFromRestoreReport` build the body from a verifier report. `reportDigest` is `sha256(stableStringify(report))`, so an auditor can match it against the archived report.

CI can run the gate offline:

```bash
npm run release:gate -- --readiness --migrations=mig-001,mig-002 --recovery-evidence=./release-evidence.json
```

The file is a JSON array of evidence bodies plus `submittedBy`. Entries are **re-validated and re-fingerprinted**, and a malformed file fails the gate. Without `--recovery-evidence` the check is `SKIPPED`, which is the same output as before this change.

## Paths

| Path | Result |
|---|---|
| Normal | evidence recorded and attributed to `submittedBy` (caller wallet); gate `GO` when all migrations are covered |
| Retry | identical resubmission of an `evidenceId` returns the stored record with `replayed: true`, no duplicate |
| Conflict | same `evidenceId` with different content: `409` (use a new id; evidence is append-only) |
| Invalid | bad digest (must be lowercase sha256 hex), unknown kind/outcome, unparseable or future `capturedAt` (more than 5 min skew): `400` |
| Recovery after failure | submit a newer passing record; it supersedes the failed one |
| Authorization | submit/list need `manage_incidents` or maintainer (guard plus service re-check, `403`); a wallet address is required for attribution |

## Edge cases

- **Empty release:** no migrations means `recovery:evidence` passes ("no recovery evidence required").
- **Process restart:** the store is in-memory, like the readiness history. After a restart evidence must be re-submitted. The gate **fails closed** (`NO_GO`), never open. The store keeps the newest 1,000 records.
- **Evidence for other migrations** is ignored.
- **Clock skew:** `capturedAt` up to 5 minutes in the future is tolerated.

## Compatibility, migration and rollback

- New check categories `recovery_evidence` and `event_schema` extend a string union. Clients that switch on category should treat unknown values as opaque.
- `ReleaseReadinessGateReport` gains optional `recoveryEvidence` and `eventSchemaDrift` fields.
- When `RecoveryEvidenceService` is not wired (the standalone CLI without the flag, or older modules), the check is `SKIPPED` and non-blocking, so existing pipelines keep their verdicts.
- **Deployment note:** inside the API the service is wired, so the gate starts blocking releases that contain migrations until evidence is submitted. Run the drills before the first release after deploying.
- Rollback: revert the PR. Nothing is persisted.
