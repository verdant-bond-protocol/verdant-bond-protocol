/**
 * Cross-service event schema drift detection (#541).
 *
 * The contract map (`cross-service-contract-map.ts`, #368) says what every
 * domain event looks like *today*. Nothing stopped a change to that map — or a
 * producer emitting fields the map never declared — from silently breaking a
 * consumer on another service. This module closes both gaps:
 *
 *   1. Static drift: the map is snapshotted to a committed baseline
 *      (`event-schema-baseline.json`). `detectSchemaDrift` diffs the live map
 *      against it, classifies every change as BREAKING / COMPATIBLE / INFO, and
 *      enforces the event's semver rule:
 *        - BREAKING change     -> major version bump required
 *        - COMPATIBLE change   -> at least a minor bump required
 *        - `immutable-strict`  -> no payload change at all, bump or not
 *        - version regression  -> always a violation
 *      A change that carries the required bump is reported but is not a
 *      violation; the baseline is then re-recorded in the same PR.
 *
 *   2. Runtime drift: `EventSchemaDriftMonitor.observe` checks events actually
 *      seen on a channel against the map (missing/mistyped fields, unknown
 *      fields, wrong producer, major mismatch). Redelivered events (retry, DLQ
 *      replay) are de-duplicated by `eventId` so a retry storm does not inflate
 *      drift counts.
 *
 * Pure apart from the monitor's bounded in-memory state. No clock: `now` is
 * injected. See docs/event-schema-drift.md.
 */

import { createHash } from 'crypto';
import {
  CROSS_SERVICE_CONTRACT_MAP,
  CrossServiceDomainEvent,
  FieldDefinition,
  ServiceContract,
  validateCrossServiceEvent,
} from './cross-service-contract-map';

export const EVENT_SCHEMA_BASELINE_FORMAT = 1;

export interface BaselineField {
  name: string;
  type: FieldDefinition['type'];
  required: boolean;
  pattern?: string;
}

export interface BaselineEvent {
  schemaVersion: string;
  producer: string;
  semverRule: ServiceContract['semverRule'];
  allowedFailureBehavior: ServiceContract['allowedFailureBehavior'];
  /** Sorted by name. */
  fields: BaselineField[];
  /** `consumer@channel`, sorted. */
  consumers: string[];
}

export interface EventSchemaBaseline {
  format: number;
  /** Sorted by event name. */
  events: Record<string, BaselineEvent>;
  /** sha256 over the canonical `events` body. */
  digest: string;
}

export type DriftSeverity = 'BREAKING' | 'COMPATIBLE' | 'INFO';

export type DriftKind =
  | 'event_added'
  | 'event_removed'
  | 'producer_changed'
  | 'semver_rule_changed'
  | 'failure_behavior_changed'
  | 'field_added_optional'
  | 'field_added_required'
  | 'field_removed'
  | 'field_type_changed'
  | 'field_made_required'
  | 'field_made_optional'
  | 'field_pattern_changed'
  | 'consumer_added'
  | 'consumer_removed';

export interface DriftFinding {
  eventName: string;
  kind: DriftKind;
  severity: DriftSeverity;
  field?: string;
  detail: string;
}

export type DriftViolationCode =
  | 'missing_major_bump'
  | 'missing_minor_bump'
  | 'immutable_schema_changed'
  | 'version_regressed'
  | 'invalid_version'
  | 'baseline_digest_mismatch';

export interface DriftViolation {
  eventName: string;
  code: DriftViolationCode;
  detail: string;
  remediation: string;
}

export type DriftStatus = 'NO_DRIFT' | 'COMPATIBLE_DRIFT' | 'BREAKING_DRIFT';

export interface SchemaDriftReport {
  status: DriftStatus;
  /** True when there are no violations: every change carries its required bump. */
  passed: boolean;
  findings: DriftFinding[];
  violations: DriftViolation[];
  baselineDigest: string;
  currentDigest: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Baseline snapshot
// ─────────────────────────────────────────────────────────────────────────────

function digestEvents(events: Record<string, BaselineEvent>): string {
  return createHash('sha256').update(JSON.stringify(events)).digest('hex');
}

function snapshotContract(contract: ServiceContract): BaselineEvent {
  const fields = [...contract.payloadSchema]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => {
      const field: BaselineField = { name: f.name, type: f.type, required: f.required };
      if (f.pattern !== undefined) field.pattern = f.pattern;
      return field;
    });
  const consumers = contract.consumers.map((c) => `${c.consumer}@${c.channel}`).sort();
  return {
    schemaVersion: contract.schemaVersion,
    producer: contract.producer,
    semverRule: contract.semverRule,
    allowedFailureBehavior: contract.allowedFailureBehavior,
    fields,
    consumers,
  };
}

/**
 * Canonical, order-independent snapshot of a contract map. Descriptions are
 * deliberately excluded: rewording documentation is not drift.
 */
export function snapshotContractMap(
  map: Record<string, ServiceContract> = CROSS_SERVICE_CONTRACT_MAP,
): EventSchemaBaseline {
  const events: Record<string, BaselineEvent> = {};
  for (const name of Object.keys(map).sort()) {
    events[name] = snapshotContract(map[name]);
  }
  return { format: EVENT_SCHEMA_BASELINE_FORMAT, events, digest: digestEvents(events) };
}

// ─────────────────────────────────────────────────────────────────────────────
// Semver helpers
// ─────────────────────────────────────────────────────────────────────────────

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

export function parseSemver(version: string): [number, number, number] | null {
  const match = SEMVER.exec(version ?? '');
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Static drift detection
// ─────────────────────────────────────────────────────────────────────────────

function diffEvent(name: string, base: BaselineEvent, cur: BaselineEvent): DriftFinding[] {
  const findings: DriftFinding[] = [];
  const push = (kind: DriftKind, severity: DriftSeverity, detail: string, field?: string) =>
    findings.push({ eventName: name, kind, severity, detail, ...(field ? { field } : {}) });

  if (base.producer !== cur.producer) {
    push('producer_changed', 'BREAKING', `producer changed from ${base.producer} to ${cur.producer}`);
  }
  if (base.semverRule !== cur.semverRule) {
    push('semver_rule_changed', 'BREAKING', `semver rule changed from ${base.semverRule} to ${cur.semverRule}`);
  }
  if (base.allowedFailureBehavior !== cur.allowedFailureBehavior) {
    push(
      'failure_behavior_changed',
      'BREAKING',
      `failure behavior changed from ${base.allowedFailureBehavior} to ${cur.allowedFailureBehavior}`,
    );
  }

  const baseFields = new Map(base.fields.map((f) => [f.name, f]));
  const curFields = new Map(cur.fields.map((f) => [f.name, f]));

  for (const [fieldName, bf] of baseFields) {
    const cf = curFields.get(fieldName);
    if (!cf) {
      push('field_removed', 'BREAKING', `field "${fieldName}" was removed`, fieldName);
      continue;
    }
    if (bf.type !== cf.type) {
      push('field_type_changed', 'BREAKING', `field "${fieldName}" type changed ${bf.type} -> ${cf.type}`, fieldName);
    }
    if (!bf.required && cf.required) {
      push('field_made_required', 'BREAKING', `field "${fieldName}" became required`, fieldName);
    }
    if (bf.required && !cf.required) {
      // Consumers may dereference it unconditionally today.
      push('field_made_optional', 'BREAKING', `field "${fieldName}" is no longer guaranteed`, fieldName);
    }
    if ((bf.pattern ?? '') !== (cf.pattern ?? '')) {
      push('field_pattern_changed', 'BREAKING', `field "${fieldName}" validation pattern changed`, fieldName);
    }
  }
  for (const [fieldName, cf] of curFields) {
    if (baseFields.has(fieldName)) continue;
    if (cf.required) {
      push('field_added_required', 'BREAKING', `new required field "${fieldName}" (old producers omit it)`, fieldName);
    } else {
      push('field_added_optional', 'COMPATIBLE', `new optional field "${fieldName}"`, fieldName);
    }
  }

  const baseConsumers = new Set(base.consumers);
  const curConsumers = new Set(cur.consumers);
  for (const c of curConsumers) {
    if (!baseConsumers.has(c)) push('consumer_added', 'INFO', `consumer ${c} subscribed`);
  }
  for (const c of baseConsumers) {
    if (!curConsumers.has(c)) push('consumer_removed', 'INFO', `consumer ${c} unsubscribed`);
  }
  return findings;
}

function checkVersioning(
  name: string,
  base: BaselineEvent,
  cur: BaselineEvent,
  findings: DriftFinding[],
): DriftViolation[] {
  const violations: DriftViolation[] = [];
  const baseV = parseSemver(base.schemaVersion);
  const curV = parseSemver(cur.schemaVersion);
  if (!baseV || !curV) {
    violations.push({
      eventName: name,
      code: 'invalid_version',
      detail: `schemaVersion must be MAJOR.MINOR.PATCH (baseline ${base.schemaVersion}, current ${cur.schemaVersion})`,
      remediation: 'Fix the schemaVersion string in cross-service-contract-map.ts',
    });
    return violations;
  }
  if (compareSemver(curV, baseV) < 0) {
    violations.push({
      eventName: name,
      code: 'version_regressed',
      detail: `schemaVersion went backwards ${base.schemaVersion} -> ${cur.schemaVersion}`,
      remediation: 'Versions are monotonic; restore the baseline version or bump forward',
    });
    return violations;
  }

  const payloadChanged = findings.some((f) => f.kind.startsWith('field_'));
  if (base.semverRule === 'immutable-strict' && payloadChanged) {
    violations.push({
      eventName: name,
      code: 'immutable_schema_changed',
      detail: `"${name}" is immutable-strict; its payload schema cannot change even with a version bump`,
      remediation: `Revert the payload change, or publish a new event name (e.g. "${name}.v${curV[0] + 1}") and migrate consumers`,
    });
  }

  const hasBreaking = findings.some((f) => f.severity === 'BREAKING');
  const hasCompatible = findings.some((f) => f.severity === 'COMPATIBLE');
  if (hasBreaking && curV[0] <= baseV[0]) {
    violations.push({
      eventName: name,
      code: 'missing_major_bump',
      detail: `breaking change(s) to "${name}" require a major bump from ${base.schemaVersion}`,
      remediation: `Set schemaVersion to ${baseV[0] + 1}.0.0 and add a consumer migration note, or revert the change`,
    });
  } else if (!hasBreaking && hasCompatible && compareSemver(curV, [baseV[0], baseV[1] + 1, 0]) < 0) {
    violations.push({
      eventName: name,
      code: 'missing_minor_bump',
      detail: `additive change(s) to "${name}" require at least a minor bump from ${base.schemaVersion}`,
      remediation: `Set schemaVersion to ${baseV[0]}.${baseV[1] + 1}.0`,
    });
  }
  return violations;
}

/**
 * Diffs `current` against `baseline`. A tampered baseline (digest does not
 * match its own body) is a violation in itself: it would otherwise let a
 * hand-edited baseline launder a breaking change.
 */
export function detectSchemaDrift(
  baseline: EventSchemaBaseline,
  current: EventSchemaBaseline = snapshotContractMap(),
): SchemaDriftReport {
  const findings: DriftFinding[] = [];
  const violations: DriftViolation[] = [];

  if (digestEvents(baseline.events) !== baseline.digest) {
    violations.push({
      eventName: '*',
      code: 'baseline_digest_mismatch',
      detail: 'baseline digest does not match its events; the baseline was edited by hand',
      remediation: 'Regenerate it with `npm run schema:drift -- --update-baseline --reason="..."`',
    });
  }

  const names = new Set([...Object.keys(baseline.events), ...Object.keys(current.events)]);
  for (const name of [...names].sort()) {
    const base = baseline.events[name];
    const cur = current.events[name];
    if (!base) {
      findings.push({ eventName: name, kind: 'event_added', severity: 'COMPATIBLE', detail: `new event "${name}"` });
      continue;
    }
    if (!cur) {
      findings.push({
        eventName: name,
        kind: 'event_removed',
        severity: 'BREAKING',
        detail: `event "${name}" removed; consumers ${base.consumers.join(', ')} still expect it`,
      });
      violations.push({
        eventName: name,
        code: 'missing_major_bump',
        detail: `event "${name}" cannot be removed while it is in the baseline`,
        remediation: 'Deprecate it first (keep emitting), migrate consumers, then remove it and re-record the baseline',
      });
      continue;
    }
    const eventFindings = diffEvent(name, base, cur);
    findings.push(...eventFindings);
    violations.push(...checkVersioning(name, base, cur, eventFindings));
  }

  const status: DriftStatus = findings.some((f) => f.severity === 'BREAKING')
    ? 'BREAKING_DRIFT'
    : findings.some((f) => f.severity === 'COMPATIBLE')
      ? 'COMPATIBLE_DRIFT'
      : 'NO_DRIFT';

  return {
    status,
    passed: violations.length === 0,
    findings,
    violations,
    baselineDigest: baseline.digest,
    currentDigest: current.digest,
  };
}

/** Structural guard for a baseline loaded from disk. */
export function isEventSchemaBaseline(value: unknown): value is EventSchemaBaseline {
  const v = value as EventSchemaBaseline;
  return (
    !!v &&
    typeof v === 'object' &&
    v.format === EVENT_SCHEMA_BASELINE_FORMAT &&
    typeof v.digest === 'string' &&
    !!v.events &&
    typeof v.events === 'object'
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Runtime drift monitor
// ─────────────────────────────────────────────────────────────────────────────

export interface ObservedEvent extends CrossServiceDomainEvent {
  /** Delivery-independent id; redeliveries of the same event share it. */
  eventId?: string;
}

export interface ObservationResult {
  eventName: string;
  /** False when this eventId was already observed (retry/redelivery). */
  counted: boolean;
  conforms: boolean;
  errors: string[];
  unknownFields: string[];
}

export interface RuntimeDriftEntry {
  eventName: string;
  producer: string;
  observed: number;
  nonConforming: number;
  unknownFields: string[];
  lastErrors: string[];
  lastSeenAt: string;
}

export interface RuntimeDriftSummary {
  observed: number;
  nonConforming: number;
  duplicatesIgnored: number;
  entries: RuntimeDriftEntry[];
}

const DEFAULT_DEDUPE_WINDOW = 10_000;
const MAX_TRACKED_KEYS = 500;
const MAX_UNKNOWN_FIELDS = 50;
const MAX_LAST_ERRORS = 5;

/**
 * Bounded runtime observer. Memory is O(dedupeWindow + trackedKeys), so a
 * hostile or buggy producer spraying random event names cannot exhaust it:
 * beyond MAX_TRACKED_KEYS, observations fold into a single overflow entry.
 */
export class EventSchemaDriftMonitor {
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];
  private readonly entries = new Map<string, RuntimeDriftEntry>();
  private observed = 0;
  private nonConforming = 0;
  private duplicatesIgnored = 0;

  constructor(
    private readonly contracts: Record<string, ServiceContract> = CROSS_SERVICE_CONTRACT_MAP,
    private readonly dedupeWindow = DEFAULT_DEDUPE_WINDOW,
  ) {}

  observe(event: ObservedEvent, now: Date = new Date()): ObservationResult {
    const eventName = String(event?.eventName ?? '');
    if (event?.eventId) {
      if (this.seen.has(event.eventId)) {
        this.duplicatesIgnored++;
        return { eventName, counted: false, conforms: true, errors: [], unknownFields: [] };
      }
      this.remember(event.eventId);
    }

    let validation: { valid: boolean; errors: string[] };
    try {
      validation = validateCrossServiceEvent(event, this.contracts);
    } catch (err: any) {
      // A malformed envelope (e.g. no schemaVersion) is drift, not a crash
      // in the consumer that is reporting it.
      validation = { valid: false, errors: [`Malformed event envelope: ${err?.message ?? String(err)}`] };
    }
    const contract = this.contracts[eventName];
    const declared = new Set(contract?.payloadSchema.map((f) => f.name) ?? []);
    const unknownFields = contract
      ? Object.keys(event.payload ?? {}).filter((k) => !declared.has(k)).sort()
      : [];
    const conforms = validation.valid && unknownFields.length === 0;
    const errors = [
      ...validation.errors,
      ...unknownFields.map((f) => `Undeclared field "${f}" in event "${eventName}" payload`),
    ];

    this.observed++;
    if (!conforms) this.nonConforming++;

    const key = this.entries.size >= MAX_TRACKED_KEYS && !this.entries.has(`${eventName}|${event.producer}`)
      ? '*overflow*|*'
      : `${eventName}|${event.producer}`;
    const entry = this.entries.get(key) ?? {
      eventName: key === '*overflow*|*' ? '*overflow*' : eventName,
      producer: key === '*overflow*|*' ? '*' : String(event.producer),
      observed: 0,
      nonConforming: 0,
      unknownFields: [],
      lastErrors: [],
      lastSeenAt: now.toISOString(),
    };
    entry.observed++;
    entry.lastSeenAt = now.toISOString();
    if (!conforms) {
      entry.nonConforming++;
      for (const f of unknownFields) {
        if (!entry.unknownFields.includes(f) && entry.unknownFields.length < MAX_UNKNOWN_FIELDS) {
          entry.unknownFields.push(f);
        }
      }
      entry.lastErrors = [...errors, ...entry.lastErrors].slice(0, MAX_LAST_ERRORS);
    }
    this.entries.set(key, entry);

    return { eventName, counted: true, conforms, errors, unknownFields };
  }

  summary(): RuntimeDriftSummary {
    const entries = [...this.entries.values()]
      .map((e) => ({ ...e, unknownFields: [...e.unknownFields].sort(), lastErrors: [...e.lastErrors] }))
      .sort((a, b) => b.nonConforming - a.nonConforming || a.eventName.localeCompare(b.eventName));
    return {
      observed: this.observed,
      nonConforming: this.nonConforming,
      duplicatesIgnored: this.duplicatesIgnored,
      entries,
    };
  }

  reset(): void {
    this.seen.clear();
    this.seenOrder.length = 0;
    this.entries.clear();
    this.observed = 0;
    this.nonConforming = 0;
    this.duplicatesIgnored = 0;
  }

  private remember(id: string): void {
    this.seen.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > this.dedupeWindow) {
      this.seen.delete(this.seenOrder.shift()!);
    }
  }
}
