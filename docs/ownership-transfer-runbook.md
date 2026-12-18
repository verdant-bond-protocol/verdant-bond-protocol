# Ownership Transfer Acceptance and Expiry

This runbook covers the in-memory `OwnershipTransferService` (`api/src/ownership/ownership-transfer.service.ts`) used for resource ownership handoff.

## Flow
1. `initiate({resourceId, actorId, toOwnerId, ttlMs?})` creates a `PENDING` transfer.
2. `accept(transferId, actorId)` completes handoff for the nominated owner before expiry.
3. `cancel(transferId, actorId, reason?)` cancels a pending transfer (initiating owner only).
4. `expire(transferId)` marks a stale pending transfer as `EXPIRED` when TTL elapsed.
5. `retry(transferId, actorId, ttlMs?)` creates a new pending transfer after `EXPIRED`/`CANCELLED`.

## Error / authorization mapping
- unknown transfer/resource: `NOT_FOUND` (map to `OWNERSHIP_TRANSFER_NOT_FOUND` at API boundary)
- wrong actor: `UNAUTHORIZED` (map to `OWNERSHIP_TRANSFER_UNAUTHORIZED`)
- bad input (missing/self nominee): `INVALID_INPUT` (map to `OWNERSHIP_TRANSFER_INVALID`)
- pending conflict / wrong state: `CONFLICT` (map to `OWNERSHIP_TRANSFER_PENDING` where applicable)
- acceptance after TTL: `EXPIRED` (map to `OWNERSHIP_TRANSFER_EXPIRED`)

## Edge cases
- Only one pending transfer per resource.
- Accepting after TTL records an `EXPIRED` audit event and preserves original owner.
- `get()`/`listForResource()` apply stale-expiry before returning.
- `listForResource()` is deterministic for mixed statuses: status priority (`PENDING`, `ACCEPTED`, `REJECTED`, `CANCELLED`, `EXPIRED`) then `createdAt` then `id`.
- Audit trail is append-only per resource and includes retry lineage.

## Recovery / rollback
- If nominee misses TTL, owner retries with `retry()` (new transfer ID) or initiates a new transfer.
- No on-chain/stateful external side effects in this service; rollback is cancel-before-accept.
- For accidental wrong nominee, cancel pending transfer and initiate a corrected one.
