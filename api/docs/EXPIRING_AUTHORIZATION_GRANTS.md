# Expiring authorization grants

`AuthorizationService` issues scoped grants to a subject for a positive TTL.
Sensitive action handlers should call `isAuthorized(subjectAddress, scope)`
with the authenticated subject and the exact action/resource scope; a grant
for one action or resource does not authorize another.

## Expiry, renewal, and revocation

- Authorization ends at `expiresAt` (`now >= expiresAt`), without waiting for
  the cleanup endpoint. Cleanup only persists the `Expired` status and audit
  entry; failed cleanup does not extend a grant.
- The original grantor or subject may renew an expired grant. Renewal creates a
  new grant ID and expiry and links both records; it does not reactivate the old
  grant. Revoked grants cannot be renewed, and each grant can be renewed only
  once.
- Only the original grantor may revoke. Revocation immediately denies
  authorization and remains final regardless of the natural expiry.
- Invalid/non-positive TTL values are rejected before a grant is stored.

## Recovery and compatibility

The grant store is in-memory, so a process restart loses grants; callers must
fail closed when a grant is absent and re-issue one through the existing
authorized grant route. Cleanup is safe to repeat and only transitions active
records whose expiry has passed. These checks are additive and do not change
the existing grant/list/renew/revoke response shapes or routes.

Automated coverage is in `src/authorizations/authorization.service.spec.ts`.
