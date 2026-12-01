/**
 * Schema Evolution Guardrails for Stored Records and Public API Responses.
 *
 * Implements:
 * 1. Schema version registry and SemVer delta rules.
 * 2. Strict rejection vs. sanitization policies for unknown fields.
 * 3. Deprecated field lifecycles (warn, fallback transform, sunset rejection).
 * 4. Bi-directional forward & backward compatibility transforms.
 * 5. Cross-service event schema drift detection (fingerprinting + drift report).
 *
 * Resolves Issue #354.
 */

import {
  SchemaVersion,
  createSchemaMetadata,
} from './schema-versioning.ts';
import type {
  SchemaMetadata,
  VersionedRecord,
} from './schema-versioning.ts';

export type UnknownFieldPolicy =
  | 'REJECT'            // Throws error immediately (strict mode for ledger/financial records).
  | 'STRIP'             // Strips unknown fields (standard mode for public ingress/egress).
  | 'PRESERVE_EXTENSION'; // Isolates unknown fields into an `extensions` namespace.

export interface DeprecatedFieldDef {
  fieldName: string;
  deprecatedSinceVersion: SchemaVersion;
  removedInVersion: SchemaVersion;
  canonicalReplacement: string;
  fallbackTransform?: (oldValue: any, currentData: Record<string, any>) => any;
  sunsetNotice: string;
}

export interface SchemaFieldDef {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  required: boolean;
  defaultValue?: any;
}

export interface EntitySchemaDefinition {
  entityName: string;
  targetVersion: SchemaVersion;
  fields: SchemaFieldDef[];
  deprecatedFields: DeprecatedFieldDef[];
  unknownFieldPolicy: UnknownFieldPolicy;
}

export type SchemaEvolutionErrorCode =
  | 'unknown_field_rejected'
  | 'deprecated_field_removed'
  | 'missing_required_field'
  | 'incompatible_version'
  | 'migration_failed'
  | 'unauthorized_schema_access';

export class SchemaEvolutionError extends Error {
  readonly code: SchemaEvolutionErrorCode;

  constructor(message: string, code: SchemaEvolutionErrorCode) {
    super(message);
    this.name = 'SchemaEvolutionError';
    this.code = code;
  }
}

export interface IngressProcessResult<T = any> {
  processedData: T;
  version: SchemaVersion;
  strippedFields: string[];
  deprecationWarnings: string[];
}

export interface EgressProjectResult<T = any> {
  projectedData: T;
  targetVersion: SchemaVersion;
  deprecationNotices: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// CROSS-SERVICE EVENT SCHEMA DRIFT DETECTION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Structural description of an event payload as published by a producer or
 * expected by a consumer. Field types are the canonical type tags.
 */
export interface EventSchemaDescriptor {
  eventType: string;
  serviceName: string;
  version: SchemaVersion;
  fields: SchemaFieldDef[];
}

export type DriftKind =
  | 'field_added'
  | 'field_removed'
  | 'type_changed'
  | 'requiredness_changed'
  | 'version_mismatch';

export interface SchemaDriftIssue {
  kind: DriftKind;
  field?: string;
  detail: string;
  /** Breaking changes require a major version bump or migration. */
  breaking: boolean;
}

export interface SchemaDriftReport {
  eventType: string;
  producer: string;
  consumer: string;
  drifted: boolean;
  breaking: boolean;
  issues: SchemaDriftIssue[];
  /** Stable SHA-256-like fingerprint of canonical producer shape. */
  producerFingerprint: string;
  consumerFingerprint: string;
}

/**
 * Deterministic, dependency-free 32-bit FNV-1a hash over a canonical string.
 * Used to fingerprint event shapes so services can cheaply compare contracts.
 */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

function canonicalizeFields(fields: SchemaFieldDef[]): string {
  return [...fields]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((f) => `${f.name}:${f.type}:${f.required ? 'req' : 'opt'}`)
    .join('|');
}

export function fingerprintEventSchema(descriptor: EventSchemaDescriptor): string {
  const canonical = `${descriptor.eventType}@${descriptor.version}#${canonicalizeFields(descriptor.fields)}`;
  return fnv1a(canonical);
}

/**
 * Compares a producer's published event schema against a consumer's expected
 * schema and reports drift. Breaking drift: removed fields, type changes,
 * optional→required tightening, or a major version mismatch.
 */
export function detectEventSchemaDrift(
  producer: EventSchemaDescriptor,
  consumer: EventSchemaDescriptor,
): SchemaDriftReport {
  if (producer.eventType !== consumer.eventType) {
    throw new SchemaEvolutionError(
      `Event type mismatch: producer "${producer.eventType}" vs consumer "${consumer.eventType}".`,
      'incompatible_version',
    );
  }

  const issues: SchemaDriftIssue[] = [];
  const producerByName = new Map(producer.fields.map((f) => [f.name, f]));
  const consumerByName = new Map(consumer.fields.map((f) => [f.name, f]));

  // Consumer expects a field the producer no longer publishes → breaking.
  for (const [name, cField] of consumerByName) {
    const pField = producerByName.get(name);
    if (!pField) {
      issues.push({
        kind: 'field_removed',
        field: name,
        detail: `Consumer expects "${name}" but producer ${producer.serviceName} no longer publishes it.`,
        breaking: cField.required,
      });
      continue;
    }
    if (pField.type !== cField.type) {
      issues.push({
        kind: 'type_changed',
        field: name,
        detail: `Field "${name}" type changed from ${cField.type} (consumer) to ${pField.type} (producer).`,
        breaking: true,
      });
    }
    if (pField.required !== cField.required) {
      // Optional→required on producer is breaking only if consumer omits it.
      const tightened = pField.required && !cField.required;
      issues.push({
        kind: 'requiredness_changed',
        field: name,
        detail: `Field "${name}" requiredness changed (consumer: ${cField.required}, producer: ${pField.required}).`,
        breaking: tightened,
      });
    }
  }

  // Producer publishes a field the consumer doesn't know → additive, non-breaking.
  for (const [name, pField] of producerByName) {
    if (!consumerByName.has(name)) {
      issues.push({
        kind: 'field_added',
        field: name,
        detail: `Producer publishes new field "${name}" unknown to consumer.`,
        // A new *required* field the consumer cannot supply would break the producer contract for the consumer's writes; treat as non-breaking for reads.
        breaking: false,
      });
    }
  }

  if (producer.version.split('.')[0] !== consumer.version.split('.')[0]) {
    issues.push({
      kind: 'version_mismatch',
      detail: `Major version mismatch: producer ${producer.version} vs consumer ${consumer.version}.`,
      breaking: true,
    });
  }

  return {
    eventType: producer.eventType,
    producer: producer.serviceName,
    consumer: consumer.serviceName,
    drifted: issues.length > 0,
    breaking: issues.some((i) => i.breaking),
    issues,
    producerFingerprint: fingerprintEventSchema(producer),
    consumerFingerprint: fingerprintEventSchema(consumer),
  };
}

/**
 * Authorization gate: only registered producers may publish a schema for an
 * event type, and consumers may only be checked against schemas they are
 * entitled to read. Throws on unauthorized access.
 */
export interface SchemaAccessPolicy {
  /** service name -> set of event types it may produce */
  producers: Record<string, string[]>;
  /** service name -> set of event types it may consume */
  consumers: Record<string, string[]>;
}

export function assertDriftCheckAuthorized(
  policy: SchemaAccessPolicy,
  producer: EventSchemaDescriptor,
  consumer: EventSchemaDescriptor,
): void {
  const produces = policy.producers[producer.serviceName] ?? [];
  if (!produces.includes(producer.eventType)) {
    throw new SchemaEvolutionError(
      `Service "${producer.serviceName}" is not authorized to produce "${producer.eventType}".`,
      'unauthorized_schema_access',
    );
  }
  const consumes = policy.consumers[consumer.serviceName] ?? [];
  if (!consumes.includes(consumer.eventType)) {
    throw new SchemaEvolutionError(
      `Service "${consumer.serviceName}" is not authorized to consume "${consumer.eventType}".`,
      'unauthorized_schema_access',
    );
  }
}

/**
 * Authorized drift check: enforces access policy, then detects drift.
 * Pure function; no side effects, so a failed check leaves no state to roll back.
 */
export function checkEventSchemaDrift(
  policy: SchemaAccessPolicy,
  producer: EventSchemaDescriptor,
  consumer: EventSchemaDescriptor,
): SchemaDriftReport {
  assertDriftCheckAuthorized(policy, producer, consumer);
  return detectEventSchemaDrift(producer, consumer);
}

// ─────────────────────────────────────────────────────────────────────────────
// CANONICAL BOND SCHEMA DEFINITIONS
// ─────────────────────────────────────────────────────────────────────────────

export const BOND_ENTITY_SCHEMA: EntitySchemaDefinition = {
  entityName: 'Bond',
  targetVersion: SchemaVersion.V2_0_0,
  fields: [
    { name: 'id', type: 'string', required: true },
    { name: 'symbol', type: 'string', required: true },
    { name: 'faceValue', type: 'string', required: true },
    { name: 'interestRate', type: 'number', required: true },
    { name: 'creditType', type: 'string', required: false, defaultValue: 'Carbon' },
    { name: 'totalSubscribed', type: 'string', required: false, defaultValue: '0' },
    { name: 'projectRegistryId', type: 'string', required: true },
    { name: 'status', type: 'string', required: true, defaultValue: 'Active' },
    { name: 'maturityStatus', type: 'string', required: false, defaultValue: 'Active' },
    { name: 'metadata', type: 'object', required: false },
  ],
  deprecatedFields: [
    {
      fieldName: 'projectId',
      deprecatedSinceVersion: SchemaVersion.V1_2_0,
      removedInVersion: SchemaVersion.V2_0_0,
      canonicalReplacement: 'projectRegistryId',
      fallbackTransform: (oldVal) => String(oldVal),
      sunsetNotice: 'Field "projectId" has been superseded by "projectRegistryId".',
    },
    {
      fieldName: 'legacyCouponRate',
      deprecatedSinceVersion: SchemaVersion.V1_1_0,
      removedInVersion: SchemaVersion.V2_0_0,
      canonicalReplacement: 'interestRate',
      fallbackTransform: (oldVal) => Number(oldVal) / 100,
      sunsetNotice: 'Field "legacyCouponRate" in basis points has been replaced by decimal "interestRate".',
    },
  ],
  unknownFieldPolicy: 'REJECT', // Strict for financial entity records
};

export class SchemaEvolutionGuardrails {
  /**
   * Processes stored record or request payload on write path (Ingress).
   * Validates required fields, applies unknown-field policies, and resolves deprecations.
   */
  static processIngress(
    rawData: Record<string, any>,
    schema: EntitySchemaDefinition,
    policyOverride?: UnknownFieldPolicy,
  ): IngressProcessResult {
    const policy = policyOverride || schema.unknownFieldPolicy;
    const strippedFields: string[] = [];
    const deprecationWarnings: string[] = [];

    const allowedFieldNames = new Set(schema.fields.map((f) => f.name));
    const deprecatedMap = new Map(schema.deprecatedFields.map((d) => [d.fieldName, d]));

    const workingData: Record<string, any> = { ...rawData };

    // 1. Check for deprecated fields
    for (const [key, val] of Object.entries(rawData)) {
      if (deprecatedMap.has(key)) {
        const dep = deprecatedMap.get(key)!;
        deprecationWarnings.push(
          `Field "${key}" is deprecated since ${dep.deprecatedSinceVersion}. Please use "${dep.canonicalReplacement}". ${dep.sunsetNotice}`,
        );

        // Map fallback to canonical replacement if canonical field was omitted
        if (workingData[dep.canonicalReplacement] === undefined && dep.fallbackTransform) {
          workingData[dep.canonicalReplacement] = dep.fallbackTransform(val, workingData);
        }

        // In latest target version V2_0_0, remove legacy field from stored record
        delete workingData[key];
      }
    }

    // 2. Enforce unknown fields policy
    const extensions: Record<string, any> = {};
    for (const key of Object.keys(workingData)) {
      if (!allowedFieldNames.has(key)) {
        if (policy === 'REJECT') {
          throw new SchemaEvolutionError(
            `Unknown field "${key}" rejected under strict schema guardrail for ${schema.entityName}.`,
            'unknown_field_rejected',
          );
        } else if (policy === 'STRIP') {
          strippedFields.push(key);
          delete workingData[key];
        } else if (policy === 'PRESERVE_EXTENSION') {
          extensions[key] = workingData[key];
          delete workingData[key];
        }
      }
    }

    if (policy === 'PRESERVE_EXTENSION' && Object.keys(extensions).length > 0) {
      workingData.extensions = extensions;
    }

    // 3. Enforce required fields and defaults
    for (const field of schema.fields) {
      if (workingData[field.name] === undefined || workingData[field.name] === null) {
        if (field.required) {
          throw new SchemaEvolutionError(
            `Missing required field "${field.name}" for ${schema.entityName}.`,
            'missing_required_field',
          );
        } else if (field.defaultValue !== undefined) {
          workingData[field.name] = field.defaultValue;
        }
      }
    }

    return {
      processedData: workingData,
      version: schema.targetVersion,
      strippedFields,
      deprecationWarnings,
    };
  }

  /**
   * Projects stored record to client target version on read path (Egress).
   * Ensures public API consumers receive canonical shapes or legacy fallback shapes.
   */
  static projectEgress(
    data: Record<string, any>,
    targetVersion: SchemaVersion,
    schema: EntitySchemaDefinition,
  ): EgressProjectResult {
    const deprecationNotices: string[] = [];
    const projected: Record<string, any> = { ...data };

    if (targetVersion === SchemaVersion.V1_0_0 || targetVersion === SchemaVersion.V1_1_0) {
      // Downward projection: map canonical replacement back to legacy fields for older clients
      for (const dep of schema.deprecatedFields) {
        if (projected[dep.canonicalReplacement] !== undefined && projected[dep.fieldName] === undefined) {
          projected[dep.fieldName] = projected[dep.canonicalReplacement];
          deprecationNotices.push(
            `Response projected with legacy field "${dep.fieldName}". Migrate to "${dep.canonicalReplacement}".`,
          );
        }
      }
    }

    return {
      projectedData: projected,
      targetVersion,
      deprecationNotices,
    };
  }

  /**
   * Automated verification of schema backward and forward compatibility.
   */
  static verifyCompatibility(
    legacyFixture: Record<string, any>,
    legacyVersion: SchemaVersion,
    schema: EntitySchemaDefinition,
  ): { backwardCompatible: boolean; forwardCompatible: boolean; transformed: any } {
    // Backward compatibility: Can latest version read and process legacy record?
    const ingress = this.processIngress(legacyFixture, schema, 'STRIP');
    const backwardCompatible = ingress.processedData.projectRegistryId !== undefined;

    // Forward compatibility: Can processed record be projected back for legacy client?
    const egress = this.projectEgress(ingress.processedData, legacyVersion, schema);
    const forwardCompatible = egress.projectedData.projectId !== undefined;

    return {
      backwardCompatible,
      forwardCompatible,
      transformed: ingress.processedData,
    };
  }
}
