# Cross-Service Event Schema Drift Detection (#541)

Code: `api/src/common/contracts/event-schema-drift.ts` (pure), `event-schema-drift.service.ts` (Nest), `event-schema-baseline.ts` (generated baseline), `api/scripts/verify-event-schema-drift.ts` (CLI).

The contract map (`cross-service-contract-map.ts`, #368) describes every domain event exchanged between the Soroban contracts, the oracle feeders, the API and the clients. This feature catches two kinds of drift:

1. **Static drift.** The map changed but the version did not say so. The live map is compared with a committed baseline snapshot.
2. **Runtime drift.** A producer emitted something the map does not declare. Events observed on a channel are checked against the map.

## Static drift rules

The baseline is a canonical snapshot of the map. It does not depend on the order of fields, consumers or keys, and it ignores descriptions, so rewording docs is not drift. It holds a sha256 `digest` of its own body.

| Change | Severity | Required version bump |
|---|---|---|
| Field removed, type changed, made required, made optional, pattern changed | BREAKING | major |
| New **required** field | BREAKING | major |
| Producer / semver rule / failure behaviour changed | BREAKING | major |
| Event removed | BREAKING | not allowed while it is in the baseline (deprecate, migrate consumers, then remove) |
| New **optional** field, new event | COMPATIBLE | at least minor |
| Consumer subscribed / unsubscribed | INFO | none |

Further rules:
- Any payload change to an `immutable-strict` event is a violation, even with a major bump. Publish a new event name such as `order.filled.v2` instead.
- A version that goes backwards, or a malformed version, is a violation.
- A baseline whose digest does not match its body (a hand edit) is a violation.

A change that carries its required bump is *reported* (`COMPATIBLE_DRIFT` / `BREAKING_DRIFT`) but `passed: true`. The baseline is then re-recorded in the same PR.

## Workflow

```bash
cd api
npm run schema:drift              # exit 0 no drift, 1 violations, 2 versioned drift not yet recorded
npm run schema:drift -- --json
npm run schema:drift -- --update-baseline --reason="add optional isin to bond.issued"
```

`--update-baseline` needs a reason of at least 10 characters, and it **refuses to run while violations exist**, so it cannot launder an unversioned breaking change. The regenerated `event-schema-baseline.ts` is reviewed like code, and the diff shows exactly which events changed.

The drift check also runs as:
- the Jest test `event-schema-drift.spec.ts › committed baseline`, which fails CI on any drift;
- the blocking release-readiness check `events:schema-drift` (#688). It is `WARN` while versioned drift has not been recorded, or when non-conforming events have been seen at runtime.

## Runtime monitor

Consumers call `EventSchemaDriftService.observe(event)` for each inbound cross-service event. It reports:
- missing or mistyped required fields;
- wrong producer;
- a major version mismatch;
- **undeclared fields**;
- a malformed envelope, which is reported as drift instead of throwing.

`observe` never throws. The consumer still applies the contract's `allowedFailureBehavior` (fail-closed, dead-letter-retry, circuit-breaker-pause); the monitor only reports.

| Path | Behaviour |
|---|---|
| Normal | conforming event counted |
| Failure | non-conforming event counted, with its errors and unknown fields |
| Retry / DLQ replay | same `eventId` within the last 10,000 ids is ignored (`duplicatesIgnored`), so redeliveries do not inflate counts |
| Cardinality attack | more than 500 distinct `event|producer` keys fold into one `*overflow*` bucket; memory stays bounded |
| Authorization | `GET /status/event-schema-drift` needs JWT + `manage_incidents` (or maintainer); the service re-checks the actor (403 otherwise) |

## Compatibility, migration and rollback

- This change adds behaviour only. `validateCrossServiceEvent` gained an optional `map` argument that defaults to the global map, so existing callers are unchanged.
- No storage or on-chain changes. Runtime counters are in-memory and reset on restart.
- Rollback: revert the PR. Nothing persists outside the repo. To recover from an accidental bad baseline, check out the previous `event-schema-baseline.ts`; the digest check confirms it is intact.
