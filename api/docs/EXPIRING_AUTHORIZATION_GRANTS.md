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

## Capability grants for sensitive actions (#660)

Pass `"sensitive": true` when granting (`POST /authorizations`) to issue a
capability for a sensitive action, for example `bond:redeem:7`. Compared with an
ordinary grant:

| Rule | Ordinary grant | Sensitive capability |
|---|---|---|
| Longest TTL, per grant or renewal | unlimited | `MAX_SENSITIVE_GRANT_TTL_MS` (1 hour); above it → `invalid_expiry` |
| Grant to yourself | allowed | refused (`unauthorized_actor`) |
| Who may renew | grantor or subject | grantor only; the subject cannot extend their own capability |
| Renewal | stays ordinary | stays sensitive, and the cap applies again |

Enforce a capability on a route with the guard:

```ts
@Post(':bondId/redeem')
@UseGuards(JwtAuthGuard, CapabilityGuard)
@RequireCapability('bond:redeem:{bondId}')
redeem(...) {}
```

`{name}` placeholders are filled from route params, so a grant for one resource
never opens another. A template that cannot be filled fails closed with 403.
The guard checks on every request and caches nothing. A capability that expired
a second ago, or was revoked mid-session, stops working on the next call,
retries included. Refusals use 403 with a `code` the client can act on:

- `CAPABILITY_REQUIRED`: no grant for this scope.
- `CAPABILITY_EXPIRED`: ask the grantor to renew it.
- `CAPABILITY_REVOKED`: final, so a new grant is needed.

A missing user is answered with 401. On success the request carries
`capabilityGrantId`, which an audit log can record.

Compatibility: `sensitive` defaults to `false`, and existing grants and routes
behave exactly as before. The guard is opt-in and is not applied to any existing
endpoint, so no client contract changes. To roll back, remove the decorator from
a route; grants need no migration.

Coverage: `src/authorizations/capability-grants.spec.ts`.
