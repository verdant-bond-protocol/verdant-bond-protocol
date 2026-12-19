import { FeatureFlagsController } from './feature-flags.controller';
import {
  FeatureFlag,
  FeatureFlagStatus,
  FeatureFlagsService,
} from './feature-flags.service';
import { FeatureFlagsRollbackService } from './feature-flags-rollback.service';

describe('FeatureFlagsController', () => {
  let controller: FeatureFlagsController;
  let flagsService: FeatureFlagsService;
  let rollbackService: FeatureFlagsRollbackService;

  const adminReq = {
    user: { walletAddress: 'admin1', roles: ['admin'], permissions: ['manage_feature_flags'] },
  } as any;

  const unauthorizedReq = {
    user: { walletAddress: 'viewer1', roles: ['viewer'], permissions: [] },
  } as any;

  beforeEach(() => {
    flagsService = new FeatureFlagsService();
    rollbackService = new FeatureFlagsRollbackService(flagsService);
    controller = new FeatureFlagsController(flagsService, rollbackService);
  });

  describe('GET /feature-flags', () => {
    it('returns all flag states with rollback info', () => {
      const result = controller.getAllFlags();
      expect(result.flags).toHaveProperty(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(result.rollback).toHaveProperty(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(typeof result.auditEntryCount).toBe('number');
    });
  });

  describe('GET /feature-flags/:flag', () => {
    it('returns detailed state for a valid flag', () => {
      const result = controller.getFlag(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(result.state).toBeDefined();
      expect(result.state.flag).toBe(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(Array.isArray(result.auditLog)).toBe(true);
    });

    it('rejects an unknown flag', () => {
      expect(() => controller.getFlag('NOT_A_FLAG')).toThrow('Unknown feature flag');
    });
  });

  describe('POST /feature-flags/:flag/transition', () => {
    it('performs an enable transition with reason', () => {
      const result = controller.transitionFeature(
        FeatureFlag.ENABLE_SECONDARY_MARKET,
        { action: 'enable', reason: 'staged rollout' } as any,
        adminReq,
      );
      expect(result.currentState.status).toBe(FeatureFlagStatus.ENABLED);
      expect(result.currentState.rolloutPercentage).toBe(100);
    });

    it('performs a canary transition', () => {
      const result = controller.transitionFeature(
        FeatureFlag.ENABLE_SECONDARY_MARKET,
        { action: 'canary', reason: 'canary test' } as any,
        adminReq,
      );
      expect(result.currentState.stage).toBe('CANARY');
      expect(result.currentState.rolloutPercentage).toBeGreaterThan(0);
    });

    it('performs an emergency disable transition', () => {
      flagsService.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, 'pre-enable');
      const result = controller.transitionFeature(
        FeatureFlag.ENABLE_SECONDARY_MARKET,
        { action: 'emergency_disable', reason: 'incident response' } as any,
        adminReq,
      );
      expect(result.currentState.status).toBe(FeatureFlagStatus.EMERGENCY);
    });

    it('rejects transitions without a reason', () => {
      expect(() =>
        controller.transitionFeature(
          FeatureFlag.ENABLE_SECONDARY_MARKET,
          { action: 'enable', reason: '' } as any,
          adminReq,
        ),
      ).toThrow();
    });

    it('rejects unknown flags', () => {
      expect(() =>
        controller.transitionFeature(
          'BOGUS_FLAG',
          { action: 'enable', reason: 'test' } as any,
          adminReq,
        ),
      ).toThrow('Unknown feature flag');
    });
  });

  describe('POST /feature-flags/:flag/emergency-disable', () => {
    it('emergency disables with a reason', () => {
      flagsService.enableFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, 'test');
      const result = controller.emergencyDisable(
        FeatureFlag.ENABLE_SECONDARY_MARKET,
        { reason: 'exploit detected' },
        adminReq,
      );
      expect(result.currentState.status).toBe(FeatureFlagStatus.EMERGENCY);
    });

    it('rejects empty reason', () => {
      expect(() =>
        controller.emergencyDisable(
          FeatureFlag.ENABLE_SECONDARY_MARKET,
          { reason: '' },
          adminReq,
        ),
      ).toThrow('non-empty reason');
    });
  });

  describe('POST /feature-flags/:flag/rollback', () => {
    it('rolls back to a previous snapshot', () => {
      controller.transitionFeature(
        FeatureFlag.ENABLE_SECONDARY_MARKET,
        { action: 'enable', reason: 'first' } as any,
        adminReq,
      );
      const result = controller.rollbackFeature(
        FeatureFlag.ENABLE_SECONDARY_MARKET,
        { reason: 'revert' },
        adminReq,
      );
      expect(result.action).toBe('rollback');
    });

    it('throws when no snapshot exists', () => {
      expect(() =>
        controller.rollbackFeature(FeatureFlag.ENABLE_SECONDARY_MARKET, {}, adminReq),
      ).toThrow();
    });
  });

  describe('GET /feature-flags/:flag/health', () => {
    it('returns healthy when no metric breaches', () => {
      const result = controller.verifyHealth(FeatureFlag.ENABLE_SECONDARY_MARKET);
      expect(result.healthy).toBe(true);
    });
  });

  describe('POST /feature-flags/:flag/re-enable', () => {
    it('re-enables after rollback when health is clean', () => {
      flagsService.emergencyDisable(FeatureFlag.ENABLE_SECONDARY_MARKET, 'incident');
      const result = controller.reEnableAfterRollback(
        FeatureFlag.ENABLE_SECONDARY_MARKET,
        { reason: 'recovered' },
        adminReq,
      );
      expect(result.success).toBe(true);
    });
  });
});
