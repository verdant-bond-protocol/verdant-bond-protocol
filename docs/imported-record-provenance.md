# Cryptographic Provenance for Imported Records (#652)

## Overview

`ImportedRecordProvenanceService` (`api/src/imports/imported-record-provenance.service.ts`) binds committed import batches (`ImportBatch`) and each active `ImportTraceEntry` to a signed, tamper-evident provenance envelope managed by `EvidenceProvenanceService`.

## Design & Existing Contract Preservation

- **Preserves `ImportBatch` wire contract**: Provenance receipts are stored alongside `ImportBatch` without mutating `ImportBatch` fields or existing `ImportPipelineService` endpoints.
- **Record-level Merkle inclusion proofs**: Each active `ImportTraceEntry` is hashed canonically (`computeTraceLeafHash`) and committed into an RFC 6962 SHA-256 Merkle tree with per-record inclusion proofs (`ImportedRecordProvenanceReceipt`).
- **Dual Ed25519 key support**: Supports both `ed25519-spki` PEM keys and native Stellar `stellar-ed25519` StrKey keys.

## Paths Covered

- **Normal**: `attestCommittedBatch` attests committed/partially_committed batches and emits verifiable per-record receipts; `verifyImportedRecord` verifies leaf digest, Merkle proof, envelope digest, active signer trust, and revocation status.
- **Failure**: Tampered payloads, forged Merkle proofs, untrusted/revoked signers, empty traces, and non-committed batches fail closed.
- **Retry**: Repeated calls to `attestCommittedBatch` with the same batch state/idempotency key return the exact original envelope and receipts without advancing the hash chain.
- **Authorization**: Attestation and rollback revocation require `ADMIN` role (`ForbiddenException` otherwise).
- **Recovery / Rollback**: `rollbackBatchProvenance` marks the provenance envelope and all record receipts as `revoked` (append-only, preserving forensic history) so subsequent verifications fail closed with `revoked_provenance`.
