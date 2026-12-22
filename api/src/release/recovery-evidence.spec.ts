import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { nativeToScVal } from '@stellar/stellar-sdk';
import { Permission, Role } from '../auth/rbac';
import { MigrationSafetyService } from '../migrations/migration-safety.service';
import { ReleaseGateService } from '../status/release-gate/release-gate.service';
import { SUPPORTED_CONTRACT_SCHEMA_VERSION } from '../status/release-gate/release-gate.interface';
import {
  digestReport,
  evaluateRecoveryEvidence,
  evidenceFromRestoreReport,
  evidenceFromRollbackReport,
  fingerprintEvidence,
  RecoveryEvidenceInput,
  RecoveryEvidenceRecord,
} from './recovery-evidence';
import { RecoveryEvidenceService } from './recovery-evidence.service';

const NOW = new Date('2026-12-20T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = (offsetMs: number) => new Date(NOW.getTime() + offsetMs).toISOString();
const DIGEST = 'a'.repeat(64);

const admin = { walletAddress: 'GMAINTAINER', roles: [Role.MAINTAINER], permissions: [] as string[] };
const incidentManager = { walletAddress: 'GINCIDENT', permissions: [Permission.MANAGE_INCIDENTS] };
const investor = { walletAddress: 'GINVESTOR', roles: [Role.INVESTOR], permissions: [Permission.SUBSCRIBE_BOND] };

function input(overrides: Partial<RecoveryEvidenceInput> = {}): RecoveryEvidenceInput {
  return {
    evidenceId: 'ev-1',
    migrationId: 'mig-001',
    kind: 'ROLLBACK_DRILL',
    outcome: 'PASSED',
    capturedAt: iso(-HOUR),
    reportDigest: DIGEST,
    ...overrides,
  };
}

function record(overrides: Partial<RecoveryEvidenceInput> = {}, submittedAt = iso(-HOUR)): RecoveryEvidenceRecord {
  const i = input(overrides);
  return { ...i, submittedBy: 'GMAINTAINER', submittedAt, fingerprint: fingerprintEvidence(i) };
}

const bothPassing = (migrationId = 'mig-001', capturedAt = iso(-HOUR)) => [
  record({ evidenceId: `${migrationId}-rb`, migrationId, kind: 'ROLLBACK_DRILL', capturedAt }),
  record({ evidenceId: `${migrationId}-rs`, migrationId, kind: 'SNAPSHOT_RESTORE', capturedAt }),
];

describe('Recovery evidence release gate (#688)', () => {
  describe('evaluateRecoveryEvidence (pure)', () => {
    it('is READY when every release migration has fresh passing drill + restore after its dry-run', () => {
      const report = evaluateRecoveryEvidence({
        releaseMigrationIds: ['mig-001', 'mig-002'],
        evidence: [...bothPassing('mig-001'), ...bothPassing('mig-002')],
        latestPassingDryRunAt: { 'mig-001': iso(-2 * HOUR), 'mig-002': iso(-2 * HOUR) },
        now: NOW,
      });
      expect(report.status).toBe('READY');
      expect(report.blockers).toEqual([]);
      expect(report.migrations[0].checks.map((c) => c.name)).toEqual([
        'rollback-drill-present',
        'rollback-drill-passed',
        'rollback-drill-fresh',
        'rollback-drill-current',
        'snapshot-restore-present',
        'snapshot-restore-passed',
        'snapshot-restore-fresh',
        'snapshot-restore-current',
      ]);
    });

    it('treats an empty release as trivially READY', () => {
      expect(evaluateRecoveryEvidence({ releaseMigrationIds: [], evidence: [], now: NOW }).status).toBe('READY');
    });

    it('blocks a migration with no evidence of a required kind', () => {
      const report = evaluateRecoveryEvidence({
        releaseMigrationIds: ['mig-001'],
        evidence: [record({ kind: 'ROLLBACK_DRILL' })],
        now: NOW,
      });
      expect(report.blockers).toEqual(['mig-001']);
      expect(report.migrations[0].checks.find((c) => !c.passed)).toMatchObject({
        name: 'snapshot-restore-present',
      });
    });

    it('lets a later failure supersede an earlier pass, and a later pass recover it (retry path)', () => {
      const failedLater = [
        ...bothPassing('mig-001', iso(-3 * HOUR)),
        record({ evidenceId: 'rb-2', kind: 'ROLLBACK_DRILL', outcome: 'FAILED', capturedAt: iso(-2 * HOUR), summary: 'CRITICAL_MISMATCH' }),
      ];
      const blocked = evaluateRecoveryEvidence({ releaseMigrationIds: ['mig-001'], evidence: failedLater, now: NOW });
      expect(blocked.status).toBe('BLOCKED');
      expect(blocked.migrations[0].checks.find((c) => !c.passed)?.detail).toContain('CRITICAL_MISMATCH');

      const recovered = evaluateRecoveryEvidence({
        releaseMigrationIds: ['mig-001'],
        evidence: [...failedLater, record({ evidenceId: 'rb-3', kind: 'ROLLBACK_DRILL', capturedAt: iso(-HOUR) })],
        now: NOW,
      });
      expect(recovered.status).toBe('READY');
    });

    it('blocks stale evidence beyond the freshness window', () => {
      const report = evaluateRecoveryEvidence({
        releaseMigrationIds: ['mig-001'],
        evidence: bothPassing('mig-001', iso(-8 * 24 * HOUR)),
        now: NOW,
      });
      expect(report.migrations[0].checks.filter((c) => !c.passed).map((c) => c.name)).toEqual([
        'rollback-drill-fresh',
        'snapshot-restore-fresh',
      ]);
      expect(
        evaluateRecoveryEvidence({
          releaseMigrationIds: ['mig-001'],
          evidence: bothPassing('mig-001', iso(-8 * 24 * HOUR)),
          now: NOW,
          maxEvidenceAgeMs: 30 * 24 * HOUR,
        }).status,
      ).toBe('READY');
    });

    it('blocks evidence captured before the latest passing dry-run (migration changed since)', () => {
      const report = evaluateRecoveryEvidence({
        releaseMigrationIds: ['mig-001'],
        evidence: bothPassing('mig-001', iso(-3 * HOUR)),
        latestPassingDryRunAt: { 'mig-001': iso(-HOUR) },
        now: NOW,
      });
      expect(report.migrations[0].checks.filter((c) => !c.passed).map((c) => c.name)).toEqual([
        'rollback-drill-current',
        'snapshot-restore-current',
      ]);
    });

    it('ignores evidence recorded for other migrations', () => {
      const report = evaluateRecoveryEvidence({
        releaseMigrationIds: ['mig-001'],
        evidence: bothPassing('mig-999'),
        now: NOW,
      });
      expect(report.status).toBe('BLOCKED');
    });
  });

  describe('verifier report adapters', () => {
    it('maps rollback verification CLEAN to PASSED and anything else to FAILED', () => {
      const clean = {
        overallStatus: 'CLEAN' as const,
        isReadOnly: true,
        timestamp: iso(-HOUR),
        checkedComponents: ['bonds'],
        recordsRequiringRepair: [],
        summaryText: 'ok',
      };
      const ev = evidenceFromRollbackReport('rb-x', 'mig-001', clean, 'ipfs://bafy');
      expect(ev).toMatchObject({ kind: 'ROLLBACK_DRILL', outcome: 'PASSED', capturedAt: clean.timestamp, artifactRef: 'ipfs://bafy' });
      expect(ev.reportDigest).toBe(digestReport({ ...clean }));
      expect(evidenceFromRollbackReport('rb-y', 'mig-001', { ...clean, overallStatus: 'PARTIAL_REPAIR_REQUIRED' }).outcome).toBe('FAILED');
    });

    it('maps snapshot restore VERIFIED to PASSED and binds the digest to the full report', () => {
      const report = {
        status: 'VERIFIED' as const,
        snapshotCapturedAt: iso(-5 * HOUR),
        verifiedAt: iso(-HOUR),
        mismatches: [],
        warnings: [],
        rebuiltHolderIndex: {} as any,
      };
      const ev = evidenceFromRestoreReport('rs-x', 'mig-001', report);
      expect(ev).toMatchObject({ kind: 'SNAPSHOT_RESTORE', outcome: 'PASSED', capturedAt: report.verifiedAt });
      expect(evidenceFromRestoreReport('rs-y', 'mig-001', { ...report, status: 'FAILED' }).outcome).toBe('FAILED');
      expect(evidenceFromRestoreReport('rs-z', 'mig-001', { ...report, warnings: [{} as any] }).reportDigest).not.toBe(
        ev.reportDigest,
      );
    });
  });

  describe('RecoveryEvidenceService', () => {
    let service: RecoveryEvidenceService;
    beforeEach(() => (service = new RecoveryEvidenceService()));

    it('records evidence attributed to the submitting actor (normal path)', () => {
      const { record: rec, replayed } = service.submit(incidentManager, input(), NOW);
      expect(replayed).toBe(false);
      expect(rec).toMatchObject({ submittedBy: 'GINCIDENT', submittedAt: NOW.toISOString() });
      expect(rec.fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(service.list(admin)).toHaveLength(1);
    });

    it('replays an identical resubmission without duplicating it (retry path)', () => {
      service.submit(admin, input(), NOW);
      const retry = service.submit(admin, input({ capturedAt: new Date(Date.parse(input().capturedAt)).toISOString() }), NOW);
      expect(retry.replayed).toBe(true);
      expect(service.list(admin)).toHaveLength(1);
    });

    it('rejects reusing an evidenceId with different content (409)', () => {
      service.submit(admin, input(), NOW);
      expect(() => service.submit(admin, input({ outcome: 'FAILED' }), NOW)).toThrow(ConflictException);
    });

    it.each([
      ['bad digest', { reportDigest: 'XYZ' }],
      ['uppercase digest', { reportDigest: 'A'.repeat(64) }],
      ['future capture', { capturedAt: iso(HOUR) }],
      ['unparseable capture', { capturedAt: 'yesterday' }],
      ['unknown kind', { kind: 'BACKUP' as any }],
      ['bad id', { evidenceId: 'has spaces' }],
    ])('rejects malformed input: %s (400)', (_label, overrides) => {
      expect(() => service.submit(admin, input(overrides as any), NOW)).toThrow(BadRequestException);
    });

    it('enforces authorization on submit and list', () => {
      expect(() => service.submit(undefined, input(), NOW)).toThrow(ForbiddenException);
      expect(() => service.submit(investor, input(), NOW)).toThrow(ForbiddenException);
      expect(() => service.list(investor)).toThrow(ForbiddenException);
      expect(() => service.submit({ roles: [Role.MAINTAINER] }, input(), NOW)).toThrow(BadRequestException);
    });

    it('re-validates imported records instead of trusting the file', () => {
      expect(service.importRecords([{ ...input(), submittedBy: 'GCI' }], NOW)).toBe(1);
      expect(service.importRecords([{ ...input(), submittedBy: 'GCI' }], NOW)).toBe(0);
      expect(() => service.importRecords([{ ...input({ evidenceId: 'ev-2', reportDigest: 'nope' }), submittedBy: 'GCI' }], NOW)).toThrow(
        BadRequestException,
      );
      expect(() => service.importRecords([{ ...input({ outcome: 'FAILED' }), submittedBy: 'GCI' }], NOW)).toThrow(
        ConflictException,
      );
    });
  });

  describe('ReleaseGateService integration', () => {
    let migrationSafety: MigrationSafetyService;
    let evidence: RecoveryEvidenceService;
    let gate: ReleaseGateService;

    beforeEach(async () => {
      process.env.GOVERNANCE_CONTRACT_ADDRESS = 'CAAAGOVERNANCEADDRESS1234567890';
      const config = {
        getBondIssuerAddress: () => 'CAAAABONDISSUERADDRESS1234567890',
        getCouponEngineAddress: () => 'CAACOUPONENGINEADDRESS1234567890',
        getDexRouterAddress: () => 'CAADEXROUTERADDRESS1234567890',
        getOracleConsumerAddress: () => 'CAAORACLECONSUMERADDRESS1234567890',
        getCreditRetirementAddress: () => 'CAACREDITRETIREMENTADDRESS1234567890',
        getProjectRegistryAddress: () => 'CAAPROJECTREGISTRYADDRESS1234567890',
      };
      const contracts = {
        simulateCall: jest.fn(async ({ method }: { method: string }) => {
          if (method === 'schema_version') return nativeToScVal(SUPPORTED_CONTRACT_SCHEMA_VERSION, { type: 'u32' });
          if (method === 'get_migration_window') return nativeToScVal({ is_active: false });
          return nativeToScVal(true);
        }),
      };
      migrationSafety = new MigrationSafetyService();
      migrationSafety.register({
        id: 'mig-001',
        description: 'Add delivery receipt index',
        rollback: 'DROP INDEX IF EXISTS notification_delivery_receipts_user_idx;',
        dryRun: async () => [{ target: 'notification_delivery_receipts', estimate: 10, detail: 'index' }],
        apply: async () => ({}),
        postChecks: [{ name: 'index-exists', check: async () => null }],
      });
      await migrationSafety.run('mig-001', { dryRun: true });
      evidence = new RecoveryEvidenceService();
      gate = new ReleaseGateService(config as any, contracts as any, migrationSafety, undefined, evidence);
    });

    const submitBoth = (capturedAt = new Date().toISOString()) => {
      evidence.submit(admin, input({ evidenceId: 'rb', kind: 'ROLLBACK_DRILL', capturedAt }));
      evidence.submit(admin, input({ evidenceId: 'rs', kind: 'SNAPSHOT_RESTORE', capturedAt, artifactRef: 's3://snap/1' }));
    };

    it('returns NO_GO while recovery evidence is missing', async () => {
      const report = await gate.evaluateReadinessGate({ releaseMigrationIds: ['mig-001'] }, admin);
      expect(report.decision).toBe('NO_GO');
      expect(report.blockingFailures.map((c) => c.id)).toEqual(['recovery:evidence']);
      expect(report.recoveryEvidence?.blockers).toEqual(['mig-001']);
    });

    it('returns GO once evidence is submitted and adds the snapshot to the rollback plan', async () => {
      submitBoth();
      const report = await gate.evaluateReadinessGate({ releaseMigrationIds: ['mig-001'] }, admin);
      expect(report.decision).toBe('GO');
      expect(report.checks.find((c) => c.id === 'recovery:evidence')?.status).toBe('PASS');
      expect(report.checks.find((c) => c.id === 'events:schema-drift')?.status).toBe('PASS');
      expect(report.eventSchemaDrift?.status).toBe('NO_DRIFT');
      expect(report.rollbackPlan.map((s) => s.target)).toEqual(['migration:mig-001', 'recovery:mig-001']);
      expect(report.rollbackPlan[1].action).toContain('s3://snap/1');
    });

    it('blocks again when a fresh dry-run is recorded after the evidence was captured', async () => {
      submitBoth();
      expect((await gate.evaluateReadinessGate({ releaseMigrationIds: ['mig-001'] }, admin)).decision).toBe('GO');
      await new Promise((resolve) => setTimeout(resolve, 5));
      await migrationSafety.run('mig-001', { dryRun: true });
      const report = await gate.evaluateReadinessGate({ releaseMigrationIds: ['mig-001'] }, admin);
      expect(report.decision).toBe('NO_GO');
      expect(report.blockingFailures[0].detail).toContain('rollback-drill-current');
    });

    it('still honours an authorized bypass, recording GO_WITH_BYPASS', async () => {
      gate.setBypassAuthorized(admin, true, 'Emergency hotfix INC-42 approved by on-call');
      const report = await gate.evaluateReadinessGate({ releaseMigrationIds: ['mig-001'] }, admin);
      expect(report.decision).toBe('GO_WITH_BYPASS');
    });

    it('reports SKIPPED (non-blocking) when evidence service is not wired, preserving the old contract', async () => {
      const legacy = new ReleaseGateService(
        (gate as any).configService,
        (gate as any).contractService,
        migrationSafety,
      );
      const report = await legacy.evaluateReadinessGate({ releaseMigrationIds: ['mig-001'] }, admin);
      expect(report.checks.find((c) => c.id === 'recovery:evidence')).toMatchObject({ status: 'SKIPPED', blocking: false });
      expect(report.decision).toBe('GO');
    });

    it('rejects unauthorized gate evaluation', async () => {
      await expect(gate.evaluateReadinessGate({ requireAuth: true }, investor)).rejects.toThrow(ForbiddenException);
    });
  });
});
