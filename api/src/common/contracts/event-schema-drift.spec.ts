import { ForbiddenException } from '@nestjs/common';
import { CROSS_SERVICE_CONTRACT_MAP, ServiceContract } from './cross-service-contract-map';
import { EVENT_SCHEMA_BASELINE } from './event-schema-baseline';
import {
  detectSchemaDrift,
  EventSchemaDriftMonitor,
  isEventSchemaBaseline,
  parseSemver,
  snapshotContractMap,
} from './event-schema-drift';
import { EventSchemaDriftService } from './event-schema-drift.service';
import { renderBaselineModule } from '../../../scripts/verify-event-schema-drift';

const G = (c: string) => `G${c.repeat(55)}`;
const HEX = 'a'.repeat(64);

function cloneMap(): Record<string, ServiceContract> {
  return JSON.parse(JSON.stringify(CROSS_SERVICE_CONTRACT_MAP));
}

function driftOf(mutate: (m: Record<string, ServiceContract>) => void) {
  const map = cloneMap();
  mutate(map);
  return detectSchemaDrift(snapshotContractMap(CROSS_SERVICE_CONTRACT_MAP), snapshotContractMap(map));
}

describe('Event schema drift detection (#541)', () => {
  describe('committed baseline (executable gate)', () => {
    it('matches the live contract map exactly', () => {
      const report = detectSchemaDrift(EVENT_SCHEMA_BASELINE);
      expect(report.violations).toEqual([]);
      expect(report.status).toBe('NO_DRIFT');
      expect(report.currentDigest).toBe(EVENT_SCHEMA_BASELINE.digest);
    });

    it('is a well-formed baseline and covers every registered event', () => {
      expect(isEventSchemaBaseline(EVENT_SCHEMA_BASELINE)).toBe(true);
      expect(Object.keys(EVENT_SCHEMA_BASELINE.events).sort()).toEqual(
        Object.keys(CROSS_SERVICE_CONTRACT_MAP).sort(),
      );
    });

    it('renders a module whose reason cannot break out of the comment', () => {
      const out = renderBaselineModule(snapshotContractMap(), 'evil */ process.exit(1) /*\nnext');
      expect(out).not.toMatch(/evil \*\//);
      expect(out.split('\n').filter((l) => l.includes('Last change')).length).toBe(1);
    });
  });

  describe('snapshot', () => {
    it('is independent of field, consumer and key order and of descriptions', () => {
      const map = cloneMap();
      map['bond.issued'].payloadSchema.reverse();
      map['bond.issued'].consumers.reverse();
      map['bond.issued'].description = 'reworded';
      map['bond.issued'].payloadSchema[0].description = 'reworded too';
      const reordered = Object.fromEntries(Object.entries(map).reverse());
      expect(snapshotContractMap(reordered).digest).toBe(snapshotContractMap().digest);
    });
  });

  describe('normal path: correctly versioned changes', () => {
    it('reports an optional field + minor bump as COMPATIBLE_DRIFT without violations', () => {
      const report = driftOf((m) => {
        m['bond.issued'].payloadSchema.push({ name: 'isin', type: 'string', required: false, description: '' });
        m['bond.issued'].schemaVersion = '1.1.0';
      });
      expect(report.status).toBe('COMPATIBLE_DRIFT');
      expect(report.passed).toBe(true);
      expect(report.findings).toEqual([
        expect.objectContaining({ eventName: 'bond.issued', kind: 'field_added_optional', field: 'isin' }),
      ]);
    });

    it('accepts a breaking change that carries a major bump', () => {
      const report = driftOf((m) => {
        m['coupon.distributed'].payloadSchema = m['coupon.distributed'].payloadSchema.filter(
          (f) => f.name !== 'holderCount',
        );
        m['coupon.distributed'].schemaVersion = '2.0.0';
      });
      expect(report.status).toBe('BREAKING_DRIFT');
      expect(report.passed).toBe(true);
    });

    it('treats a new event as compatible and consumer changes as informational', () => {
      const report = driftOf((m) => {
        m['bond.matured'] = { ...m['bond.issued'], eventName: 'bond.matured' };
        m['order.filled'].consumers.pop();
      });
      expect(report.passed).toBe(true);
      expect(report.findings.map((f) => [f.kind, f.severity])).toEqual(
        expect.arrayContaining([
          ['event_added', 'COMPATIBLE'],
          ['consumer_removed', 'INFO'],
        ]),
      );
    });
  });

  describe('failure path: unversioned or forbidden changes', () => {
    it.each([
      ['field removed', (m: any) => m['bond.issued'].payloadSchema.pop(), 'field_removed'],
      ['type changed', (m: any) => (m['bond.issued'].payloadSchema[0].type = 'string'), 'field_type_changed'],
      [
        'required field added',
        (m: any) => m['kyc.override'].payloadSchema.push({ name: 'x', type: 'string', required: true }),
        'field_added_required',
      ],
      ['made optional', (m: any) => (m['bond.issued'].payloadSchema[0].required = false), 'field_made_optional'],
      ['producer changed', (m: any) => (m['bond.issued'].producer = 'api:EventLedger'), 'producer_changed'],
      ['failure mode changed', (m: any) => (m['bond.issued'].allowedFailureBehavior = 'dead-letter-retry'), 'failure_behavior_changed'],
    ])('flags %s without a major bump', (_label, mutate, kind) => {
      const report = driftOf(mutate);
      expect(report.passed).toBe(false);
      expect(report.findings.map((f) => f.kind)).toContain(kind);
      expect(report.violations.map((v) => v.code)).toContain('missing_major_bump');
    });

    it('requires at least a minor bump for an additive change', () => {
      const report = driftOf((m) => {
        m['bond.issued'].payloadSchema.push({ name: 'isin', type: 'string', required: false, description: '' });
        m['bond.issued'].schemaVersion = '1.0.1';
      });
      expect(report.violations).toEqual([expect.objectContaining({ code: 'missing_minor_bump' })]);
    });

    it('rejects any payload change to an immutable-strict event, even with a major bump', () => {
      const report = driftOf((m) => {
        m['order.filled'].payloadSchema.push({ name: 'fee', type: 'string', required: false, description: '' });
        m['order.filled'].schemaVersion = '2.0.0';
      });
      expect(report.violations.map((v) => v.code)).toEqual(['immutable_schema_changed']);
      expect(report.violations[0].remediation).toContain('order.filled.v3');
    });

    it('rejects version regressions and malformed versions', () => {
      expect(driftOf((m) => (m['oracle.report_submitted'].schemaVersion = '1.0.0')).violations[0].code).toBe(
        'version_regressed',
      );
      expect(driftOf((m) => (m['bond.issued'].schemaVersion = 'v1')).violations[0].code).toBe('invalid_version');
      expect(parseSemver('1.2')).toBeNull();
    });

    it('rejects removing an event that consumers still expect', () => {
      const report = driftOf((m) => delete m['kyc.override']);
      expect(report.findings[0]).toMatchObject({ kind: 'event_removed', severity: 'BREAKING' });
      expect(report.passed).toBe(false);
    });

    it('detects a hand-edited baseline that tries to launder a change', () => {
      const tampered = JSON.parse(JSON.stringify(EVENT_SCHEMA_BASELINE));
      tampered.events['bond.issued'].fields.pop();
      const report = detectSchemaDrift(tampered);
      expect(report.violations.map((v) => v.code)).toContain('baseline_digest_mismatch');
    });
  });

  describe('runtime monitor', () => {
    const goodEvent = () => ({
      eventId: 'evt-1',
      eventName: 'order.filled',
      schemaVersion: '1.0.0',
      producer: 'contract:DEXRouter' as const,
      timestamp: '2026-12-01T00:00:00.000Z',
      payload: { orderId: 1, buyer: G('B'), seller: G('S'), filledAmount: '10', totalCost: '100' },
    });

    it('counts conforming events (normal path)', () => {
      const monitor = new EventSchemaDriftMonitor();
      expect(monitor.observe(goodEvent())).toMatchObject({ counted: true, conforms: true });
      expect(monitor.summary()).toMatchObject({ observed: 1, nonConforming: 0 });
    });

    it('flags undeclared fields, wrong producers and major mismatches (failure path)', () => {
      const monitor = new EventSchemaDriftMonitor();
      const result = monitor.observe({
        ...goodEvent(),
        eventId: 'evt-2',
        producer: 'api:SettlementService',
        schemaVersion: '2.0.0',
        payload: { ...goodEvent().payload, debugTrace: 'x' },
      });
      expect(result.conforms).toBe(false);
      expect(result.unknownFields).toEqual(['debugTrace']);
      expect(result.errors.join(' ')).toMatch(/Producer mismatch/);
      expect(result.errors.join(' ')).toMatch(/Incompatible schema version/);
      expect(monitor.summary().entries[0]).toMatchObject({ nonConforming: 1, unknownFields: ['debugTrace'] });
    });

    it('does not double count redelivered events (retry path)', () => {
      const monitor = new EventSchemaDriftMonitor();
      monitor.observe(goodEvent());
      const retry = monitor.observe(goodEvent());
      expect(retry.counted).toBe(false);
      expect(monitor.summary()).toMatchObject({ observed: 1, duplicatesIgnored: 1 });
    });

    it('forgets ids beyond the dedupe window so memory stays bounded', () => {
      const monitor = new EventSchemaDriftMonitor(CROSS_SERVICE_CONTRACT_MAP, 2);
      for (const id of ['a', 'b', 'c']) monitor.observe({ ...goodEvent(), eventId: id });
      expect(monitor.observe({ ...goodEvent(), eventId: 'a' }).counted).toBe(true);
    });

    it('treats a malformed envelope as drift instead of throwing', () => {
      const monitor = new EventSchemaDriftMonitor();
      const result = monitor.observe({ eventName: 'bond.issued', producer: 'contract:BondIssuer' } as any);
      expect(result.conforms).toBe(false);
      expect(result.errors.join(' ')).toMatch(/Malformed event envelope|Missing required field/);
    });

    it('folds unbounded event-name cardinality into an overflow bucket', () => {
      const monitor = new EventSchemaDriftMonitor();
      for (let i = 0; i < 600; i++) {
        monitor.observe({ ...goodEvent(), eventId: `x${i}`, eventName: `spam.${i}`, payload: { bytes32: HEX } });
      }
      const summary = monitor.summary();
      expect(summary.entries.length).toBeLessThanOrEqual(501);
      expect(summary.entries.some((e) => e.eventName === '*overflow*')).toBe(true);
    });
  });

  describe('authorization path', () => {
    const service = new EventSchemaDriftService();

    it('rejects anonymous callers and investors', () => {
      expect(() => service.overview(undefined)).toThrow(ForbiddenException);
      expect(() => service.overview({ walletAddress: G('I'), roles: ['investor'] })).toThrow(ForbiddenException);
    });

    it('serves maintainers and incident managers', () => {
      expect(service.overview({ roles: ['maintainer'] }).static.status).toBe('NO_DRIFT');
      expect(service.overview({ permissions: ['manage_incidents'] }).runtime.observed).toBe(0);
    });
  });
});
