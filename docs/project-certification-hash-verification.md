# Project Certification Hash Verification Before Issuance (#611)

## Overview

`CertificationHashVerifierService` verifies the integrity and provenance of a project's certification documents before `BondsService.create` consumes a Stellar nonce or invokes `issue_bond` on-chain.

## Verification Steps

1. Resolve `numericProjectId` directly or via `project:hex:<projectId>` mapping.
2. Confirm the project exists and is `Approved` (`403 Forbidden` otherwise).
3. Validate the append-only certification history (`version` contiguity and `previousCid` links).
4. Fetch the certification payload from IPFS, compute canonical SHA-256, and compare against both any pinned `CertificationVersion.contentHash` and the caller's `expectedCertificationHash` using `crypto.timingSafeEqual`.
5. Persist a verification receipt (`project:<id>:cert-verification:<hash>`) and emit `project.certification.verified` (or `project.certification.verification_failed`) to `EventLedgerService`.

## Authorization, Retry, and Fail-Closed Behavior

- **Authorization**: `POST /projects/:id/certifications/verify` requires `JwtAuthGuard` + `Permission.APPROVE_PROJECT`; `POST /bonds` requires `Permission.CREATE_BOND` + `IntentGuard` + `RiskGuard`.
- **Fail-Closed Nonce Invariant**: If verification fails or `CertificationHashVerifierService` is unavailable when verification is requested, `BondsService.create` aborts before `NonceService.next` or `issue_bond`.
- **Retry on Transient IPFS Outage**: IPFS retrieval errors surface as `503 Service Unavailable` with zero state mutation, allowing safe retry once gateways recover.
