import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Role } from '../../auth/rbac';
import { KycStatus } from '../../common/interfaces/authenticated-request.interface';
import {
  PostRuleChangeComplianceStatus,
  TrancheType,
  VersionedRuleset,
} from '../interfaces/compliance.interface';
import {
  CANONICAL_RULESET_V2026_1,
  computeRulesetAuditHash,
} from '../rules/default-ruleset';
import { ComplianceRulesEngine } from './compliance-rules.engine';
import {
  HolderMigrationPosition,
  JurisdictionRuleMigrationService,
} from './jurisdiction-rule-migration.service';
import { SanctionsService } from './sanctions.service';

function buildTargetRuleset(
  version: string,
  mutate: (jurisdictions: VersionedRuleset['jurisdictions']) => void,
): VersionedRuleset {
  const jurisdictions = JSON.parse(JSON.stringify(CANONICAL_RULESET_V2026_1.jurisdictions));
  mutate(jurisdictions);
  const raw = {
    version,
    effectiveDate: '2026-12-01T00:00:00.000Z',
    jurisdictions,
    defaultRule: { ...CANONICAL_RULESET_V2026_1.defaultRule },
  };
  return {
    ...raw,
    auditHash: computeRulesetAuditHash(raw),
  };
}

describe('JurisdictionRuleMigrationService (#779)', () => {
  let sanctionsService: SanctionsService;
  let rulesEngine: ComplianceRulesEngine;
  let migrationService: JurisdictionRuleMigrationService;

  const maintainer = { actorId: 'GMAINTAINER1', role: Role.MAINTAINER };
  const admin = { actorId: 'GADMIN1', role: 'admin' };
  const investor = { actorId: 'GINVESTOR1', role: Role.INVESTOR };
  const issuer = { actorId: 'GISSUER1', role: Role.ISSUER };
  const settlementManager = { actorId: 'GSETTLE1', role: Role.SETTLEMENT_MANAGER };

  const sampleHolders = (): HolderMigrationPosition[] => [
    {
      holderAddress: 'GHOLDER_US_RETAIL',
      bondId: 1,
      tranche: TrancheType.STANDARD,
      jurisdiction: 'US',
      holdingAmount: '8000',
      holdingAcquiredTimestamp: Date.now() - 10 * 86400 * 1000,
      kycRecord: { status: KycStatus.VERIFIED, expiresAt: Date.now() + 90 * 86400 * 1000 },
    },
    {
      holderAddress: 'GHOLDER_US_ACCREDITED',
      bondId: 1,
      tranche: TrancheType.RESTRICTED_ACCREDITED,
      jurisdiction: 'US',
      holdingAmount: '50000',
      holdingAcquiredTimestamp: Date.now() - 10 * 86400 * 1000,
      kycRecord: { status: KycStatus.ACCREDITED, expiresAt: Date.now() + 90 * 86400 * 1000 },
    },
    {
      holderAddress: 'GHOLDER_EU_GREEN',
      bondId: 2,
      tranche: TrancheType.GREEN_INSTITUTIONAL,
      jurisdiction: 'EU',
      holdingAmount: '20000',
      holdingAcquiredTimestamp: Date.now() - 10 * 86400 * 1000,
      kycRecord: { status: KycStatus.VERIFIED, expiresAt: Date.now() + 90 * 86400 * 1000 },
    },
  ];

  beforeEach(() => {
    sanctionsService = new SanctionsService();
    rulesEngine = new ComplianceRulesEngine(sanctionsService);
    migrationService = new JurisdictionRuleMigrationService(rulesEngine);
  });

  describe('Normal migration paths and financial invariants', () => {
    it('migrates holders when US retail cap tightens, placing affected retail in grace period while conserving exact balances', async () => {
      const target = buildTargetRuleset('2026.2', (j) => {
        j.US.maxRetailOfferingCap = '5000'; // Tightened from 10000 -> 5000
      });

      const holders = sampleHolders();
      const report = await migrationService.executeMigration(maintainer, {
        migrationId: 'mig-us-cap-2026-2',
        targetRuleset: target,
        holders,
        ruleChangedTimestamp: Date.now(),
        gracePeriodDays: 30,
      });

      expect(report.status).toBe('completed');
      expect(report.fromVersion).toBe('2026.1');
      expect(report.toVersion).toBe('2026.2');
      expect(rulesEngine.getActiveRuleset().version).toBe('2026.2');

      // Exact BigInt financial invariant: 8000 + 50000 + 20000 = 78000
      expect(report.totalHoldingsBefore).toBe('78000');
      expect(report.totalHoldingsAfter).toBe('78000');
      expect(report.totalHolders).toBe(3);
      expect(report.compliantCount).toBe(2);
      expect(report.gracePeriodCount).toBe(1);
      expect(report.expiredCount).toBe(0);

      const usRetail = report.outcomes.find((o) => o.holderAddress === 'GHOLDER_US_RETAIL');
      expect(usRetail?.previousStatus).toBe(PostRuleChangeComplianceStatus.COMPLIANT);
      expect(usRetail?.newStatus).toBe(PostRuleChangeComplianceStatus.NON_COMPLIANT_GRACE_PERIOD);
      expect(usRetail?.holdingAmount).toBe('8000');
      expect(usRetail?.complianceCheck.gracePeriodExpiresAt).toBeGreaterThan(Date.now());

      const usAccredited = report.outcomes.find(
        (o) => o.holderAddress === 'GHOLDER_US_ACCREDITED',
      );
      expect(usAccredited?.newStatus).toBe(PostRuleChangeComplianceStatus.COMPLIANT);
    });

    it('classifies holders as NON_COMPLIANT_EXPIRED when tranche is removed and grace period has elapsed', async () => {
      const target = buildTargetRuleset('2026.3', (j) => {
        j.EU.allowedTranches = [TrancheType.STANDARD]; // Removes GREEN_INSTITUTIONAL
      });

      const report = await migrationService.executeMigration(admin, {
        migrationId: 'mig-eu-tranche-expired',
        targetRuleset: target,
        holders: sampleHolders(),
        ruleChangedTimestamp: Date.now() - 45 * 86400 * 1000, // 45 days ago
        gracePeriodDays: 30,
      });

      expect(report.status).toBe('completed');
      expect(report.expiredCount).toBe(1);
      const euGreen = report.outcomes.find((o) => o.holderAddress === 'GHOLDER_EU_GREEN');
      expect(euGreen?.newStatus).toBe(PostRuleChangeComplianceStatus.NON_COMPLIANT_EXPIRED);
      expect(euGreen?.holdingAmount).toBe('20000'); // Principal still preserved
    });
  });

  describe('Failure paths', () => {
    it('rejects target ruleset with tampered auditHash without mutating active ruleset', async () => {
      const tampered = buildTargetRuleset('2026.bad', (j) => {
        j.US.maxRetailOfferingCap = '1000';
      });
      tampered.auditHash = '0'.repeat(64);

      await expect(
        migrationService.executeMigration(maintainer, {
          migrationId: 'mig-tampered',
          targetRuleset: tampered,
          holders: sampleHolders(),
        }),
      ).rejects.toThrow(BadRequestException);

      // Active ruleset must remain unchanged at 2026.1
      expect(rulesEngine.getActiveRuleset().version).toBe('2026.1');
    });

    it('rejects negative or malformed holder balances before activating target ruleset', async () => {
      const target = buildTargetRuleset('2026.4', (j) => {
        j.US.maxRetailOfferingCap = '5000';
      });
      const corruptedHolders = sampleHolders();
      corruptedHolders[0].holdingAmount = '-500';

      await expect(
        migrationService.executeMigration(maintainer, {
          migrationId: 'mig-corrupt-balance',
          targetRuleset: target,
          holders: corruptedHolders,
        }),
      ).rejects.toThrow(BadRequestException);

      expect(rulesEngine.getActiveRuleset().version).toBe('2026.1');
    });
  });

  describe('Retry and recovery paths', () => {
    it('reverts active ruleset on mid-migration transient failure and resumes idempotently on retry', async () => {
      const target = buildTargetRuleset('2026.5', (j) => {
        j.US.maxRetailOfferingCap = '5000';
      });

      const persisted: string[] = [];
      let failOnce = true;

      // Attempt 1: fails on holder #2 after persisting holder #1
      await expect(
        migrationService.executeMigration(maintainer, {
          migrationId: 'mig-retry-1',
          targetRuleset: target,
          holders: sampleHolders(),
          ruleChangedTimestamp: Date.now(),
          onHolderMigrated: async (outcome) => {
            if (outcome.holderAddress === 'GHOLDER_US_ACCREDITED' && failOnce) {
              failOnce = false;
              throw new Error('Transient persistence timeout');
            }
            persisted.push(outcome.holderAddress);
          },
        }),
      ).rejects.toThrow('Transient persistence timeout');

      // Engine rolled back to 2026.1 on failure, while checkpoint retained holder #1
      expect(rulesEngine.getActiveRuleset().version).toBe('2026.1');
      expect(migrationService.getMigrationReport('mig-retry-1')?.status).toBe('failed');
      expect(persisted).toEqual(['GHOLDER_US_RETAIL']);

      // Attempt 2: resumes from checkpoint — skips GHOLDER_US_RETAIL (no duplicate persistence)
      const recovered = await migrationService.executeMigration(maintainer, {
        migrationId: 'mig-retry-1',
        targetRuleset: target,
        holders: sampleHolders(),
        ruleChangedTimestamp: Date.now(),
        onHolderMigrated: async (outcome) => {
          persisted.push(outcome.holderAddress);
        },
      });

      expect(recovered.status).toBe('completed');
      expect(rulesEngine.getActiveRuleset().version).toBe('2026.5');
      expect(recovered.totalHoldingsBefore).toBe('78000');
      expect(recovered.totalHoldingsAfter).toBe('78000');
      // Each of the 3 holders persisted exactly once across both attempts
      expect(persisted).toEqual([
        'GHOLDER_US_RETAIL',
        'GHOLDER_US_ACCREDITED',
        'GHOLDER_EU_GREEN',
      ]);

      // Attempt 3: idempotent retry after completion performs zero extra work
      const extraSpy = jest.fn();
      const idempotent = await migrationService.executeMigration(maintainer, {
        migrationId: 'mig-retry-1',
        targetRuleset: target,
        holders: sampleHolders(),
        onHolderMigrated: extraSpy,
      });
      expect(idempotent.status).toBe('completed');
      expect(extraSpy).not.toHaveBeenCalled();
    });
  });

  describe('Authorization and rollback paths', () => {
    it('rejects unauthorized roles on executeMigration and rollbackMigration', async () => {
      const target = buildTargetRuleset('2026.6', (j) => {
        j.US.maxRetailOfferingCap = '5000';
      });

      for (const unauthorized of [investor, issuer, settlementManager, undefined]) {
        await expect(
          migrationService.executeMigration(unauthorized, {
            migrationId: 'mig-unauth',
            targetRuleset: target,
            holders: sampleHolders(),
          }),
        ).rejects.toThrow(ForbiddenException);

        expect(() =>
          migrationService.rollbackMigration(unauthorized, 'mig-unauth', 'unauthorized attempt'),
        ).toThrow(ForbiddenException);
      }
    });

    it('rolls back a completed migration to prior ruleset idempotently and restores holder compliance', async () => {
      const target = buildTargetRuleset('2026.7', (j) => {
        j.US.maxRetailOfferingCap = '5000';
      });

      await migrationService.executeMigration(maintainer, {
        migrationId: 'mig-rollback-1',
        targetRuleset: target,
        holders: sampleHolders(),
        ruleChangedTimestamp: Date.now(),
      });
      expect(rulesEngine.getActiveRuleset().version).toBe('2026.7');

      // Rollback to 2026.1
      const rolledBack = migrationService.rollbackMigration(
        admin,
        'mig-rollback-1',
        'Regulatory effective date deferred',
      );
      expect(rolledBack.status).toBe('rolled_back');
      expect(rolledBack.rolledBackBy).toBe('GADMIN1');
      expect(rulesEngine.getActiveRuleset().version).toBe('2026.1');

      // Verify US retail holder with 8000 is compliant again under restored 2026.1
      const recheck = rulesEngine.evaluateEligibility({
        investorAddress: 'GHOLDER_US_RETAIL',
        jurisdiction: 'US',
        tranche: TrancheType.STANDARD,
        bondId: 1,
        purchaseAmount: '8000',
        kycRecord: { status: KycStatus.VERIFIED, expiresAt: Date.now() + 90 * 86400 * 1000 },
      });
      expect(recheck.eligible).toBe(true);

      // Idempotent second rollback returns same report cleanly
      const secondRollback = migrationService.rollbackMigration(
        maintainer,
        'mig-rollback-1',
        'Duplicate rollback click',
      );
      expect(secondRollback.status).toBe('rolled_back');
      expect(secondRollback.rolledBackBy).toBe('GADMIN1');
    });
  });
});
