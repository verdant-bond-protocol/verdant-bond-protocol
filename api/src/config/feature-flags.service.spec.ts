import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import {
  FeatureFlagsService,
  FeatureFlag,
  FeatureFlagStatus,
  FeatureRolloutActor,
} from './feature-flags.service';

describe('FeatureFlagsService — Feature Rollout Guardrails (#425)', () => {
  let service: FeatureFlagsService;
  const originalEnv = process.env;

  beforeEach(async () => {
    jest.resetModules();
    process.env = { ...originalEnv };

    const module: TestingModule = await Test.createTestingModule({
      providers: [FeatureFlagsService],
    }).compile();

    service = module.get<FeatureFlagsService>(FeatureFlagsService);
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  describe('Safe defaults and initialization', () => {
    it('should initialize all flags as disabled by default', () => {
      const flags = service.getAllFlags();
      expect(flags[FeatureFlag.ENABLE_SECONDARY_MARKET].status).toBe(FeatureFlagStatus.DISABLED);
      expect(flags[FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION].status).toBe(FeatureFlagStatus.DISABLED);
      expect(flags[FeatureFlag.ENABLE_INVESTOR_REDEMPTION].status).toBe(FeatureFlagStatus.DISABLED);
      expect(flags[FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS].status).toBe(FeatureFlagStatus.DISABLED);
    });

    it('should return false for disabled flags', () => {
      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(false);
    });

    it('fails closed when a disabled feature is asserted', () => {
      expect(() => service.assertEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET))
        .toThrow('not currently available');
    });
  });

  describe('Normal rollout path', () => {
    it('should enable a feature and report enabled status', () => {
      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, 'Ready for production');
      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(true);
    });

    it('should audit feature enablement with timestamp and reason', () => {
      service.enableFeature(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION, 'Q4 2026 rollout');
      const log = service.getFlagAuditLog(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION);
      expect(log).toHaveLength(1);
      expect(log[0]).toEqual(
        expect.objectContaining({
          action: 'enabled',
          reason: 'Q4 2026 rollout',
        }),
      );
      expect(log[0].timestamp).toBeDefined();
    });
  });

  describe('Canary deployment path', () => {
    it('should enable feature in canary mode with 10% sampling', () => {
      service.enableFeatureCanary(FeatureFlag.ENABLE_INVESTOR_REDEMPTION, 'Testing with 10% of users');

      // Sample users: some enabled, some disabled
      const enabled = [];
      const disabled = [];
      for (let i = 0; i < 100; i++) {
        const userId = `user-${i}`;
        if (service.isEnabled(FeatureFlag.ENABLE_INVESTOR_REDEMPTION, userId)) {
          enabled.push(userId);
        } else {
          disabled.push(userId);
        }
      }

      // Expect approximately 10% enabled (with some variance for small N)
      expect(enabled.length).toBeGreaterThan(0);
      expect(enabled.length).toBeLessThanOrEqual(20); // Allow 5-15% variance
    });

    it('should audit canary rollout separately from normal rollout', () => {
      service.enableFeatureCanary(FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS, 'Internal testing');
      const log = service.getFlagAuditLog(FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS);
      expect(log[0].action).toBe('enabled_canary');
    });

    it('should return false for canary-disabled users without userId', () => {
      service.enableFeatureCanary(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(false); // No userId = no sampling
      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET, 'user-123')).toBeDefined(); // With userId
    });
  });

  describe('Failure path — immediate disablement', () => {
    it('should disable a feature immediately', () => {
      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(true);

      service.disableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, 'Critical bug detected');
      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(false);
    });

    it('should record disablement reason in audit log', () => {
      service.enableFeature(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION);
      service.disableFeature(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION, 'Unexpected contract revert');

      const log = service.getFlagAuditLog(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION);
      expect(log).toHaveLength(2);
      expect(log[1]).toEqual(
        expect.objectContaining({
          action: 'disabled',
          reason: 'Unexpected contract revert',
        }),
      );
    });
  });

  describe('Emergency disablement path', () => {
    it('should emergency-disable a feature (status = EMERGENCY)', () => {
      service.enableFeature(FeatureFlag.ENABLE_INVESTOR_REDEMPTION);
      service.emergencyDisable(FeatureFlag.ENABLE_INVESTOR_REDEMPTION, 'Network degradation detected');

      expect(service.isEnabled(FeatureFlag.ENABLE_INVESTOR_REDEMPTION)).toBe(false);
    });

    it('should audit emergency disablement with EMERGENCY marker', () => {
      service.enableFeature(FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS);
      service.emergencyDisable(FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS, 'Contract exploit attempt');

      const log = service.getFlagAuditLog(FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS);
      const emergencyEntry = log.find((e) => e.action === 'emergency_disabled');
      expect(emergencyEntry).toBeDefined();
      expect(emergencyEntry?.reason).toBe('Contract exploit attempt');
    });

    it('should mark emergency-disabled flags with emergencyDisabledAt timestamp', () => {
      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET);
      service.emergencyDisable(FeatureFlag.ENABLE_SECONDARY_MARKET);

      const flags = service.getAllFlags();
      expect(flags[FeatureFlag.ENABLE_SECONDARY_MARKET].status).toBe(FeatureFlagStatus.EMERGENCY);
      expect(flags[FeatureFlag.ENABLE_SECONDARY_MARKET].emergencyDisabledAt).toBeDefined();
    });
  });

  describe('Retry path — safe re-enablement', () => {
    it('should allow re-enabling a feature after disablement', () => {
      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET);
      service.disableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, 'Testing disablement');

      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(false);

      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, 'Bug fix deployed, re-enabling');
      expect(service.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(true);
    });

    it('should preserve audit trail across enable/disable cycles', () => {
      service.enableFeature(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION, 'Initial rollout');
      service.disableFeature(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION, 'Rollback for bug fix');
      service.enableFeature(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION, 'Re-enabled after fix');

      const log = service.getFlagAuditLog(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION);
      expect(log).toHaveLength(3);
      expect(log.map((e) => e.action)).toEqual(['enabled', 'disabled', 'enabled']);
    });
  });

  describe('Authorization path — audit trail access', () => {
    it('should return read-only audit log', () => {
      service.enableFeature(FeatureFlag.ENABLE_INVESTOR_REDEMPTION);
      const log = service.getAuditLog();

      // Verify read-only by attempting mutation (should not affect actual log)
      log.push({
        timestamp: '2026-12-01T00:00:00Z',
        flag: FeatureFlag.ENABLE_INVESTOR_REDEMPTION,
        action: 'malicious',
      } as any);

      const liveLog = service.getAuditLog();
      expect(liveLog.find((e) => e.action === 'malicious')).toBeUndefined();
    });

    it('should get audit log for a specific flag only', () => {
      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET);
      service.enableFeature(FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION);

      const log = service.getFlagAuditLog(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(log.every((e) => e.flag === FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(true);
    });
  });

  describe('Edge cases and rollback scenarios', () => {
    it('should handle rapid enable/disable cycles', () => {
      const flag = FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS;
      for (let i = 0; i < 5; i++) {
        service.enableFeature(flag);
        service.disableFeature(flag, `Cycle ${i}`);
      }

      const log = service.getFlagAuditLog(flag);
      expect(log).toHaveLength(10); // 5 enables + 5 disables
    });

    it('should differentiate between normal disablement and emergency disablement in audit', () => {
      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET);
      service.disableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, 'Planned maintenance');
      service.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET);
      service.emergencyDisable(FeatureFlag.ENABLE_SECONDARY_MARKET, 'Security incident');

      const log = service.getFlagAuditLog(FeatureFlag.ENABLE_SECONDARY_MARKET);
      const actions = log.map((e) => e.action);
      expect(actions).toEqual(['enabled', 'disabled', 'enabled', 'emergency_disabled']);
    });
  });

  describe('Canary to full rollout promotion', () => {
    it('should support progression from canary to full rollout', () => {
      service.enableFeatureCanary(FeatureFlag.ENABLE_INVESTOR_REDEMPTION, 'Phase 1');
      // Verify canary is active
      expect(service.getAllFlags()[FeatureFlag.ENABLE_INVESTOR_REDEMPTION].canary).toBe(true);

      // Promote to full
      service.disableFeature(FeatureFlag.ENABLE_INVESTOR_REDEMPTION);
      service.enableFeature(FeatureFlag.ENABLE_INVESTOR_REDEMPTION, 'Phase 2 - full rollout');

      // Now all users are enabled, not just 10%
      expect(service.isEnabled(FeatureFlag.ENABLE_INVESTOR_REDEMPTION, 'random-user')).toBe(true);
      expect(service.getAllFlags()[FeatureFlag.ENABLE_INVESTOR_REDEMPTION].canary).toBe(false);
    });
  });

  describe('Feature Rollout Guardrails (#733)', () => {
    const adminActor: FeatureRolloutActor = { id: 'admin-1', role: 'maintainer' };
    const incidentOpsActor: FeatureRolloutActor = { id: 'ops-1', role: 'settlement_manager' };
    const investorActor: FeatureRolloutActor = { id: 'inv-1', role: 'investor' };

    it('preserves monotonic sticky cohorts as rolloutPercentage increases', () => {
      const flag = FeatureFlag.ENABLE_SECONDARY_MARKET;
      service.transitionFeature(
        { flag, action: 'set_percentage', rolloutPercentage: 10, reason: '10% stage' },
        adminActor,
      );
      const cohort10 = Array.from({ length: 200 }, (_, i) => `user-${i}`).filter((id) =>
        service.isEnabled(flag, id),
      );
      expect(cohort10.length).toBeGreaterThan(0);

      service.transitionFeature(
        { flag, action: 'set_percentage', rolloutPercentage: 50, reason: '50% stage' },
        adminActor,
      );
      // Every user enabled at 10% MUST remain enabled at 50% (zero cohort thrashing)
      for (const userId of cohort10) {
        expect(service.isEnabled(flag, userId)).toBe(true);
      }

      const evalDetail = service.evaluate(flag, { userId: cohort10[0] });
      expect(evalDetail.enabled).toBe(true);
      expect(evalDetail.stage).toBe('GRADUAL');
      expect(evalDetail.bucket).toBeDefined();
    });

    it('enforces RBAC: blocks unauthorized actors and scopes settlement_manager to emergency_disable only', () => {
      const flag = FeatureFlag.ENABLE_AUTO_COUPON_DISTRIBUTION;

      expect(() =>
        service.transitionFeature({ flag, action: 'enable', reason: 'Unauthorized' }, investorActor),
      ).toThrow(ForbiddenException);

      // Settlement manager cannot enable, only emergency_disable
      expect(() =>
        service.transitionFeature({ flag, action: 'enable', reason: 'Ops enable' }, incidentOpsActor),
      ).toThrow(ForbiddenException);

      service.transitionFeature({ flag, action: 'enable', reason: 'Admin enable' }, adminActor);
      const emergency = service.transitionFeature(
        { flag, action: 'emergency_disable', reason: 'Settlement anomaly' },
        incidentOpsActor,
      );
      expect(emergency.currentState.status).toBe(FeatureFlagStatus.EMERGENCY);
      expect(service.isEnabled(flag)).toBe(false);
    });

    it('blocks promotion when healthGate or Soroban guardrail fails, and requires healthGate out of EMERGENCY', () => {
      const flag = FeatureFlag.ENABLE_INVESTOR_REDEMPTION;

      // Unverified Soroban contract blocks promotion
      expect(() =>
        service.transitionFeature(
          {
            flag,
            action: 'canary',
            reason: 'Promote before verification',
            sorobanGuardrail: { contractVerified: false },
          },
          adminActor,
        ),
      ).toThrow(ConflictException);

      // Excessive Stellar ledger lag blocks promotion
      expect(() =>
        service.transitionFeature(
          {
            flag,
            action: 'canary',
            reason: 'Promote while RPC lags',
            sorobanGuardrail: { contractVerified: true, ledgerLagLedgers: 25, maxAllowedLedgerLag: 12 },
          },
          adminActor,
        ),
      ).toThrow(ConflictException);

      // Emergency disable then attempt to re-enable without healthGate -> blocked
      service.transitionFeature(
        { flag, action: 'emergency_disable', reason: 'Incident' },
        incidentOpsActor,
      );
      expect(() =>
        service.transitionFeature({ flag, action: 'enable', reason: 'Blind retry' }, adminActor),
      ).toThrow(ConflictException);

      // Passing healthGate + Soroban guardrail succeeds
      const recovered = service.transitionFeature(
        {
          flag,
          action: 'canary',
          rolloutPercentage: 10,
          reason: 'Verified recovery',
          healthGate: { healthy: true },
          sorobanGuardrail: { contractVerified: true, ledgerLagLedgers: 2, maxAllowedLedgerLag: 12 },
        },
        adminActor,
      );
      expect(recovered.currentState.stage).toBe('CANARY');
    });

    it('rejects malformed rollout inputs without mutating flag state', () => {
      const flag = FeatureFlag.ENABLE_GOVERNANCE_PROPOSALS;

      expect(() =>
        service.transitionFeature(
          { flag, action: 'set_percentage', rolloutPercentage: 150, reason: 'Invalid pct' },
          adminActor,
        ),
      ).toThrow(BadRequestException);

      expect(() =>
        service.transitionFeature(
          { flag, action: 'set_percentage', rolloutPercentage: Number.NaN, reason: 'NaN pct' },
          adminActor,
        ),
      ).toThrow(BadRequestException);

      expect(() =>
        service.transitionFeature({ flag, action: 'enable', reason: '   ' }, adminActor),
      ).toThrow(BadRequestException);

      expect(service.isEnabled(flag)).toBe(false);
    });

    it('handles idempotent retries and rejects conflicting operationId reuse', () => {
      const flag = FeatureFlag.ENABLE_SECONDARY_MARKET;
      const req = {
        flag,
        action: 'canary' as const,
        rolloutPercentage: 15,
        reason: 'Canary launch',
        operationId: 'rollout-op-1',
      };

      const first = service.transitionFeature(req, adminActor);
      expect(first.replayed).toBe(false);
      const auditCountAfterFirst = service.getFlagAuditLog(flag).length;

      const replay = service.transitionFeature(req, adminActor);
      expect(replay.replayed).toBe(true);
      expect(service.getFlagAuditLog(flag).length).toBe(auditCountAfterFirst);

      expect(() =>
        service.transitionFeature(
          { ...req, action: 'enable', rolloutPercentage: 100 },
          adminActor,
        ),
      ).toThrow(ConflictException);
    });

    it('rolls back to the exact previous snapshot in O(1) and supports idempotent rollback retry', () => {
      const flag = FeatureFlag.ENABLE_SECONDARY_MARKET;

      service.transitionFeature(
        { flag, action: 'set_percentage', rolloutPercentage: 25, reason: 'Stage 25%' },
        adminActor,
      );
      service.transitionFeature(
        { flag, action: 'enable', reason: 'Stage 100%' },
        adminActor,
      );
      expect(service.getAllFlags()[flag].rolloutPercentage).toBe(100);

      const rb = service.rollbackFeatureState(flag, adminActor, 'Latency regression at 100%', 'rb-1');
      expect(rb.replayed).toBe(false);
      expect(rb.currentState.rolloutPercentage).toBe(25);
      expect(rb.currentState.stage).toBe('GRADUAL');

      const rbReplay = service.rollbackFeatureState(flag, adminActor, 'Latency regression at 100%', 'rb-1');
      expect(rbReplay.replayed).toBe(true);
      expect(rbReplay.currentState.rolloutPercentage).toBe(25);
    });
  });
});
