# IPFS Evidence Quorum and Repair Checks (#775)

Evidence documents (oracle reports, project prospectuses, dispute bundles) are
pinned across multiple IPFS pinning providers. A single healthy pin is not
sufficient for audit durability: if one provider drops a pin or serves
corrupted bytes, operators need a deterministic quorum check and a bounded,
idempotent repair path.

## API Contract

Both endpoints require authentication (`JwtAuthGuard`) and administrator
privileges (`AdminGuard`).

| Endpoint | Purpose | Idempotent |
| --- | --- | --- |
| `POST /projects/evidence/quorum/check` | Verify retrievability and optional SHA-256 digest across all configured pinning providers and evaluate `requiredQuorum`. | Read-only |
| `POST /projects/evidence/quorum/repair` | Check quorum and perform bounded re-pinning retries (`maxRetries`, default `2`, max `5`) when degraded or below quorum. | Yes (`Idempotency-Key`) |

Implementation:

- `IpfsEvidenceQuorumService` (`api/src/projects/ipfs-evidence-quorum.service.ts`)
- `IpfsEvidenceQuorumController` (`api/src/projects/ipfs-evidence-quorum.controller.ts`)

## Quorum States

- **`healthy`**: `healthyCount >= requiredQuorum`, `corruptedCount === 0`, and `unreachableCount === 0`.
- **`degraded`**: `healthyCount >= requiredQuorum` and `corruptedCount === 0`, but at least one provider is unreachable.
- **`quorum_lost`**: `healthyCount < requiredQuorum` or `corruptedCount > 0`.

## Edge Cases & Safety Invariants

- **Digest mismatch (`corruptedCount > 0`)**: Automatic repair **halts immediately** (`outcome: 'escalation_required'`, `attempts: 0`) without calling `ipfs.pin()`. Blindly re-pinning when a provider returns mismatched bytes risks propagating or masking tampering; operator investigation is required.
- **Transient provider failures**: Repair retries up to `maxRetries` (capped at `5`) and re-verifies quorum after each attempt, recording per-attempt errors in `errors[]`.
- **Idempotency key reuse**: Replaying `POST /projects/evidence/quorum/repair` with the same `Idempotency-Key` and identical parameters returns the cached `EvidenceRepairReport` without re-pinning. Reusing the key with different parameters returns `409 Conflict`.
- **No financial or on-chain mutation**: Quorum checks and re-pin repairs only touch off-chain IPFS pinning providers; bond balances, coupon schedules, and on-chain evidence hashes remain immutable.

## Recovery and Rollback

- **Operator recovery on `escalation_required`**:
  1. Inspect `initial.providers` and `final.providers` in the repair report to identify unreachable vs. corrupted providers.
  2. For unreachable providers, follow `docs/ipfs-pinning-runbook.md` (verify credentials, re-pin manually, or rotate provider).
  3. For corrupted providers (`hashMatches === false`), compare against the canonical on-chain digest before unpinning/re-pinning.
- **Rollback**: Remove `IpfsEvidenceQuorumController` and `IpfsEvidenceQuorumService` from `ProjectsModule`. No database schema or existing endpoint contracts are modified, so rollback requires no data migration.

## Verification

```bash
cd api
npx jest ipfs-evidence-quorum.spec.ts
```
