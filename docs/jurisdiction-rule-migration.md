# Jurisdiction-Rule Migration for Bond Holders (#779)

## 1. Overview

Regulatory updates (e.g., tightened retail offering caps, tranche restrictions, or newly embargoed jurisdictions) require migrating existing bond holders from one `VersionedRuleset` (e.g., `2026.1`) to a new version (e.g., `2026.2`) without freezing or confiscating existing holdings and without corrupting compliance state on transient failures.

`JurisdictionRuleMigrationService` (`api/src/compliance/services/jurisdiction-rule-migration.service.ts`) and its test suite (`api/src/compliance/services/jurisdiction-rule-migration.spec.ts`) provide a focused vertical slice for executing, retrying, auditing, and rolling back holder jurisdiction-rule migrations.

---

## 2. Execution Paths

1. **Normal Path**:
   - Verifies caller authorization (`Role.MAINTAINER` or `admin`).
   - Validates target ruleset SHA-256 `auditHash` via `computeRulesetAuditHash`.
   - Validates all holder `holdingAmount` values as non-negative integer strings and records `totalHoldingsBefore`.
   - Evaluates baseline status under `fromVersion`, activates `toVersion` on `ComplianceRulesEngine`, and evaluates each holder via `evaluatePostRuleChangeCompliance`:
     - `COMPLIANT`: holder satisfies the new jurisdiction rule.
     - `NON_COMPLIANT_GRACE_PERIOD`: holder breaches the new rule within the configured `gracePeriodDays` (default `30` days) and receives a non-punitive divestment/re-verification window.
     - `NON_COMPLIANT_EXPIRED`: grace period has already elapsed.
   - Asserts `totalHoldingsAfter === totalHoldingsBefore` and emits a `JurisdictionMigrationReport`.
2. **Failure Path**:
   - Tampered `auditHash` or invalid/negative `holdingAmount` fails fast with `400 Bad Request` before the active ruleset is mutated.
   - Transient persistence/callback failure mid-migration immediately reverts `ComplianceRulesEngine` to `fromVersion`, marks the report `failed`, and retains per-holder checkpoints for safe retry.
3. **Retry Path**:
   - Re-invoking `executeMigration` with the same `migrationId` skips already-checkpointed `(bondId, holderAddress)` entries so no holder is persisted or notified twice.
   - Re-invoking a `completed` `migrationId` is idempotent and returns the committed report without re-evaluating holders.
4. **Authorization & Rollback Path**:
   - `executeMigration` and `rollbackMigration` reject `investor`, `issuer`, `settlement_manager`, and unauthenticated callers with `403 Forbidden`.
   - `rollbackMigration(actor, migrationId, reason)` restores `fromVersion` on `ComplianceRulesEngine`, records `rolledBackBy`, `rolledBackAt`, and `rollbackReason`, and is idempotent on repeated invocations.

---

## 3. Financial Invariants & Backward Compatibility

- **Strict Balance Conservation**: Migrations never mutate principal balances (`totalHoldingsBefore === totalHoldingsAfter` verified via `BigInt` arithmetic).
- **Non-Punitive Transition**: Newly non-compliant holders enter `NON_COMPLIANT_GRACE_PERIOD` rather than losing principal or claimable coupons.
- **Backward Compatibility**:
  - `ComplianceRulesEngine.activateRuleset(version)` is purely additive.
  - All existing `ComplianceRulesEngine` methods, `VersionedRuleset` shapes, and `ComplianceModule` consumers remain unchanged; no schema migration is required.

---

## 4. Edge Cases

1. **Tampered Ruleset Payload**: Any modification to a jurisdiction rule without recomputing `auditHash` is rejected before activation.
2. **Mid-Batch Persistence Crash**: Active ruleset automatically reverts to `fromVersion` so live traffic is never evaluated against a half-migrated state, while completed holder checkpoints prevent duplicate work on retry.
3. **Already-Expired Grace Window**: Backdated `ruleChangedTimestamp` values older than `gracePeriodDays` immediately classify non-compliant holders as `NON_COMPLIANT_EXPIRED` while still preserving principal.
4. **Duplicate Rollback**: Calling `rollbackMigration` twice on the same `migrationId` is a safe no-op returning the original rollback metadata.

---

## 5. Recovery and Rollback Runbook

- **Mid-Migration Failure**: Inspect `getMigrationReport(migrationId)` to confirm `status === 'failed'` and active ruleset is reverted to `fromVersion`. Resolve the underlying persistence/RPC issue, then re-run `executeMigration` with the same `migrationId` to resume from the checkpoint.
- **Post-Migration Rollback**: If a regulatory effective date is deferred or a rule misconfiguration is detected after completion, call `rollbackMigration(actor, migrationId, reason)` as `maintainer`/`admin` to restore `fromVersion` immediately, then verify `rulesEngine.getActiveRuleset().version === fromVersion`.
