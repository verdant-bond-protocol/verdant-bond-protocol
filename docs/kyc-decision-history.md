# KYC Decision History with Reviewer & Evidence Provenance (#610)

## Overview

Every KYC status mutation in `KycStoreService` (`kyc-audit.log.jsonl`) now records tamper-evident provenance metadata:
- **Reviewer identity & role**: `actor` (reviewer wallet/service) and `reviewerRole`.
- **Evidence provenance**: `evidenceRefs[]` (`kind`, `reference`, 64-char SHA-256 `contentHash`, optional `provider` and `capturedAt`).
- **Cryptographic hash chain**: `sequence`, `previousDecisionHash`, and `decisionHash` (SHA-256 over canonical entry fields).

## Endpoints

- `POST /auth/kyc/:address/decisions` — Records a reviewer KYC decision (requires `JwtAuthGuard` and `approve_investor` authority), requiring non-empty `reason` and valid SHA-256 `evidenceRefs`.
- `GET /auth/kyc/:address/history` — Returns filtered decision history and provenance chain verification status (owner or authorized reviewer).
- `GET /auth/kyc/:address/provenance` — Verifies the hash chain integrity of all KYC decisions for `:address`.

## Edge Cases, Retry, and Recovery / Rollback

- **Legacy Unchained Entries**: Historical JSONL entries written before hash chaining are preserved and skipped during chain link checks while all chained entries are strictly verified.
- **Idempotent Retry**: Supplying `idempotencyKey` returns the existing `KycAuditEntry` and `KycRecord` without appending duplicate history entries.
- **Persist Rollback**: If writing to `kyc-audit.log.jsonl` or `kyc-records.json` fails, `KycStoreService.persist` restores the prior in-memory `KycRecord` so memory and disk do not diverge.
- **Snapshot Recovery**: If `kyc-records.json` becomes unreadable or corrupted, `KycStoreService.onModuleInit` replays `kyc-audit.log.jsonl` to reconstruct full KYC state and provenance.
