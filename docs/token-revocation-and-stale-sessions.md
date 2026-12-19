# Stale sessions and token revocation

**Vertical slice:** wallet session lifecycle in the API auth module. It adds a
per-wallet session epoch and a per-session deny-list; token issuance, every
guarded route, and refresh now check both.

## Files

| File | Purpose |
|------|---------|
| `api/src/auth/session-revocation.interface.ts` | `SessionClaims`, revocation authorization (`canRevokeSessions()`), security-event taxonomy/authorization (`canTriggerSecurityInvalidation()`), epoch TTL. |
| `api/src/auth/session.service.ts` | Epoch bump (`revokeAll`), jti deny-list (`revokeToken`), `assertActive()`, security-event invalidation (`invalidateOnSecurityEvent()`), Redis + in-process mirror. |
| `api/src/auth/auth.service.ts` | Stamps `sv`/`jti` on access + refresh tokens; refresh refuses stale sessions; escalates refresh-token reuse to security-event invalidation. |
| `api/src/auth/jwt.strategy.ts` | Calls `assertActive()` for every JWT-guarded route. |
| `api/src/auth/auth.controller.ts` | `POST /auth/logout`, `POST /auth/sessions/revoke/:address`, `POST /auth/sessions/security-invalidate`; KYC rejection/expiry triggers security-event invalidation. |
| `api/src/auth/session.service.spec.ts` | Session revocation tests: normal / failure / retry / authorization. |
| `api/src/auth/security-event-session-invalidation.spec.ts` | Security-event invalidation tests: normal / failure / retry / authorization. |

## Semantics

- `sv` (session version) is a monotonic counter stored at
  `session:epoch:<lowercase-address>` with a 30-day TTL (longer than the 7-day
  refresh lifetime). `revokeAll` increments it → **all** tokens minted at an
  older version are stale.
- `jti` is one random UUID per login, shared by the access and refresh tokens.
  `revokeToken(jti)` adds it to `session:revoked:<jti>` → only that session is
  revoked; a sibling session still works.
- `assertActive()` checks the deny-list first, then requires `claims.sv ?? 0 ===
  currentVersion`. An exact match (not `<`) is intentional: a token from a
  different epoch must never be honoured.

### Endpoints

| Route | Guard | Effect |
|-------|-------|--------|
| `POST /auth/logout` | JWT | Revokes the caller's own sessions. |
| `POST /auth/sessions/revoke/:address` | JWT | Revokes another wallet's sessions; allowed only for self, a maintainer/admin role, or the `auth:sessions:revoke` / `manage_incidents` permission. Enforced twice (controller + service). |
| `POST /auth/sessions/security-invalidate` | JWT | Applies a security-event invalidation for a target wallet. Requires privileged incident/admin authority, or self-service only for `KEY_COMPROMISE` / `SUSPICIOUS_ACTIVITY` on the caller's own address. |

## Security-event session invalidation

`SessionService.invalidateOnSecurityEvent(...)` applies security-event-driven
session invalidation with deterministic `eventId` deduplication.

- **Event types:** `KEY_COMPROMISE`, `ROLE_CHANGE`, `KYC_REVOKED`,
  `SANCTIONS_MATCH`, `REFRESH_TOKEN_REUSE`, `SUSPICIOUS_ACTIVITY`,
  `ADMIN_LOCKOUT`.
- **Scope:** `all_sessions` (default) bumps the target wallet epoch, invalidating
  every token minted at an older `sv`. `single_session` revokes one `jti` only.
- **Authorization:** maintainers/admins or `auth:sessions:revoke` /
  `manage_incidents` permission holders may trigger any supported event for any
  target. A wallet owner may self-trigger only `KEY_COMPROMISE` or
  `SUSPICIOUS_ACTIVITY` for their own address.
- **Automatic hooks:** refresh-token reuse escalates to a `REFRESH_TOKEN_REUSE`
  security event; KYC rejection/expiry in the auth controller escalates to
  `KYC_REVOKED` invalidation for the target wallet.

### Paths covered by tests

- **Normal:** a freshly issued token passes; legacy tokens pass at epoch 0;
  revoking one session leaves siblings intact.
- **Failure:** `revokeAll` makes older tokens stale; revoking also invalidates
  legacy tokens; unreadable Redis fails closed with 503; failed revokes surface
  an error instead of silently succeeding.
- **Retry:** `revokeToken` is idempotent; after a Redis outage a retry succeeds;
  the in-process mirror still enforces recent revocations while Redis is down.
- **Authorization:** self/admin/permission allowed, stranger forbidden with no
  side effect; `JwtStrategy` rejects a stale token on any guarded route.
- **Security-event normal:** `KEY_COMPROMISE` bumps epoch and records auditable
  history; `single_session` revokes only the targeted `jti`; refresh-token reuse
  and KYC rejection/expiry trigger automatic invalidation.
- **Security-event failure:** malformed inputs return 400; Redis outage fails
  closed with 503 and does not consume the `eventId`.
- **Security-event retry:** replaying the same `eventId` after recovery returns
  `status: 'deduplicated'` in O(1) without bumping the epoch again.
- **Security-event authorization:** privileged actors may act on any target;
  self-service is limited to own-wallet containment events; unauthorized calls
  have no side effect.

## Edge cases

- **Legacy tokens:** tokens without `sv`/`jti` are treated as version 0 with no
  jti. A single `revokeAll` invalidates all of them, which is the desired
  "revoke everything" behaviour during the rollout.
- **Exact epoch match:** after an epoch key expires (only possible after 30 days
  of inactivity — past the refresh lifetime) a token with an `sv` greater than
  0 is stale rather than accidentally valid again.
- **Partial revocation:** a revoked `jti` fails before the epoch check, so the
  operator can tell a single-device logout ("Session has been revoked") from a
  global one ("Session is stale").
- **Multiple instances:** Redis is the source of truth, so a revocation on one
  instance is visible to all others on the next request; the mirror is only a
  short-outage fallback and is never preferred while Redis is reachable.
- **Outage policy:** default is **fail closed** — if neither Redis nor the
  mirror can answer, requests get 503 rather than accepting a possibly revoked
  token. `SESSION_REVOCATION_FAIL_OPEN=true` flips this to availability-first.
- **Security-event idempotency:** `eventId` is deterministic deduplication key.
  A replay returns the original record as `deduplicated` and does not bump the
  epoch again, preventing accidental invalidation of sessions created after a
  legitimate rotation.
- **Event/target binding:** the same `eventId` cannot be reused for a different
  target wallet; mismatches are rejected.
- **Single-session scope:** `scope: 'single_session'` requires `jti`; it denies
  only that session and leaves sibling sessions active.
- **Fail-closed event handling:** when Redis is unavailable and fail-open is not
  enabled, security-event invalidation returns 503 without recording the event
  as processed, so the same `eventId` can be retried safely after recovery.

## Recovery / rollback behaviour

- Revocation is intentionally one-way: there is no "unrevoke" endpoint. The
  recovery from an accidental global revoke is for the user to sign in again,
  which issues a token at the *new* epoch. This is a deliberate safety tradeoff.
- A failed revoke (Redis unavailable) leaves the epoch unchanged and returns
  503, so the client can retry; no half-applied state is possible because the
  epoch bump and jti write are single Redis commands.
- In fail-open mode a revocation attempted during an outage is mirrored in the
  process only. When Redis recovers, operators should replay the revocation so
  other instances learn it (the operation is idempotent).
- **Security-event recovery:** retry the same `eventId` after a 503/outage. If
  the event was already applied, the service returns the recorded deduplicated
  result (no extra epoch bump). If a wrong target/event payload was used with a
  new `eventId`, apply a corrective security event with a new `eventId`; do not
  reuse the old key for a different target.
- **Security-event rollback/containment:** there is no un-revoke. Affected users
  re-authenticate to receive tokens at the current epoch. To disable automatic
  security-event hooks in an emergency, remove the specific hook calls
  (refresh-reuse / KYC rejection escalation) behind a controlled deploy; keep
  `assertActive()` enforcement unless intentionally rolling back the whole
  revocation feature as described below.
- To roll back the *feature* in an emergency: remove the `assertActive()` call
  from `JwtStrategy.validate` behind a feature flag; existing tokens (which now
  carry `sv`/`jti`) remain valid JWTs, so this is a safe, reversible switch.

## Contract compatibility / migration plan

1. **API surface:** existing `/auth/challenge`, `/auth/verify`, `/auth/refresh`
   and `/auth/profile` responses are unchanged. `POST /auth/logout` and
   `POST /auth/sessions/revoke/:address` are additive. `AuthenticatedUser`
   gains two *optional* fields, so existing consumers are unaffected.
2. **Deploy:** no DB or contract migration. The Redis epoch key is created on
   first use (absent = version 0). Existing tokens keep working until their
   natural expiry or the first revocation.
3. **Optional one-time mass invalidation:** call `revokeAll(address, adminActor)`
   for a wallet to force all its old sessions to re-authenticate. Do this only
   during an incident — it is not necessary for the rollout.
4. **Rollback:** as described above; no data cleanup is required because
   revoked keys expire automatically after 30 days.
