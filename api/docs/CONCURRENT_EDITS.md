# Conflict resolution for concurrent edits (#659)

Scope: project certification history (`PUT /projects/:id/certifications` and
`ProjectsService.addCertification`), stored as one JSON list in Redis at
`project:<id>:certifications`.

## The problem

Each write read the list, appended to it, and wrote it back. Two editors who
read version N at the same time both wrote N+1, and the later write silently
dropped the earlier editor's CID, breaking the provenance chain.

## Policy

1. **Writes to one project are serialized** in the API process. Each
   read-modify-write runs only after the previous one has settled, so no append
   is lost. A failed write releases the queue and never blocks the next writer.
2. **Concurrent appends are merged.** Certification history is append-only and
   de-duplicated by CID, so two edits that add different CIDs commute. Both land,
   in arrival order, with an unbroken `version` / `previousCid` chain.
3. **Optional optimistic check.** A client that needs "nothing changed since I
   read it" sends `expectedVersion`, set to the `totalVersions` it last saw. If
   the history has moved on and the request would add a CID, the request is
   refused with **409**:

   ```json
   { "code": "CERTIFICATION_VERSION_CONFLICT", "expectedVersion": 0, "currentVersion": 1 }
   ```

   The client re-reads, decides, and retries with the new version. A stale
   request that adds nothing new succeeds as an idempotent no-op.
4. **Retries.** A retry with the same `idempotencyKey` that queued behind the
   original gets the original's response. It is not evaluated a second time.
5. **Authorization** (owner only) is checked before a request joins the queue,
   so a refused caller never delays the owner.

## Edge cases and limits

- Serialization is per process. With several API replicas, two replicas can
  still interleave. Clients that need strict guarantees across replicas should
  send `expectedVersion`. The 409 check runs inside the serialized section of
  whichever replica handles the request, which narrows the window but does not
  close it without a distributed lock. Moving to a Redis lock (`SET NX PX`) or a
  `WATCH`/`MULTI` transaction is the follow-up if the API scales out.
- A Redis failure leaves the stored history as it was, and the next writer
  proceeds normally. History and the `project:<id>:documents` list are two
  separate writes, as they were before this change. If Redis fails between them,
  the history has the CID and the documents list does not. This is a known limit
  that this slice leaves unchanged.

## Compatibility and rollback

`expectedVersion` is optional, and requests without it behave as before except
that no append is lost. Response shapes are unchanged, apart from the new 409
when a client opts in. Rollback is a plain revert, with no stored-data
migration.

Coverage: `src/projects/certification-concurrent-edits.spec.ts`.
