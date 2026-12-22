# Signed Receipts for Governance Decisions (#780)

This document describes the Ed25519-signed receipt model for governance proposal decisions, vote-tally invariants, authorization and retry guarantees, edge cases, and recovery/rollback behavior.

## Overview

`GovernanceDecisionReceiptService` (`api/src/compliance/services/governance-decision-receipt.service.ts`) issues cryptographically signed, canonical-hashed receipts for governance proposal outcomes (`approved`, `rejected`, `executed`, `vetoed`, `emergency_paused`).

It complements `GovernanceReceiptService` (#632, compliance/ruleset mutations) without modifying any existing audit or compliance receipt contracts.

## Financial & Governance Invariants

Before any decision receipt is signed, the service enforces:

1. **Vote Conservation**: $\text{forVotes} + \text{againstVotes} + \text{abstainVotes} = \text{totalVotesCast}$.
2. **Voting Power Bound**: $\text{totalVotesCast} \le \text{eligibleVotingPower}$.
3. **Non-Negativity**: All tally counters are non-negative integers.
4. **Approval / Execution Quorum & Majority**: `approved` and `executed` outcomes require `totalVotesCast >= quorumRequired` and `forVotes > againstVotes`.

## Paths Covered

- **Normal Path**: Canonicalizes the decision payload with `stableStringify`, computes a SHA-256 `payloadHash`, signs with `Ed25519`, stores the receipt in the idempotency ledger, and verifies cleanly via `verifyDecisionReceipt`.
- **Failure Path**: Rejects broken tally invariants (`400 Bad Request`), detects tampered payloads (`payload_hash_mismatch`), tampered signatures (`signature_invalid`), and unknown signing keys (`unknown_key`).
- **Retry / Idempotency Path**:
  - Keys are scoped per `(proposalId, actor, idempotencyKey)`.
  - Identical retries replay the exact original signed receipt (`replayed: true`) with the same `receiptId` and `signature`.
  - Reusing an `idempotencyKey` with a different payload throws `409 Conflict`.
- **Authorization Path**:
  - Issuance requires an authenticated actor with `admin` or `governance_admin` role (`403 Forbidden` otherwise).
  - Verification (`verifyDecisionReceipt`) is read-only and safe for auditors.

## Edge Cases & Recovery / Rollback Behavior

- **Key Rotation**: Receipts carry `keyId` and `publicKeyPem`. Verification fails closed (`unknown_key`) if a receipt was signed by an unrecognized key.
- **Failed Issuance**: Because authorization and invariant validation run before ledger writes, failed calls leave no partial state and require no rollback.
- **Recovery on Network Timeout**: Callers retry with the same `idempotencyKey`; if the original call succeeded, the exact signed receipt is replayed (`replayed: true`).

## Contract Preservation

- `AuditReceiptService` (#260) and `GovernanceReceiptService` (#632) remain completely unchanged.

## Executable Verification

```bash
node scripts/verify-governance-decision-receipts.mjs
```
