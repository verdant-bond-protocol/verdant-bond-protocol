import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { StrKey } from '@stellar/stellar-sdk';
import { I128_MAX } from '../utils/bigint.util';
import { RiskScoringActor, RiskScoringService } from './risk-scoring.service';

describe('RiskScoringService', () => {
  let service: RiskScoringService;

  beforeEach(() => {
    service = new RiskScoringService();
  });

  describe('Risk Scoring', () => {
    it('should score low-risk action', () => {
      const score = service.scoreAction('transfer_small', 'user_1', {
        amount: BigInt('100'),
        historicalAverage: BigInt('100'),
        timeOfDay: 14,
        accountAgeMs: 365 * 24 * 60 * 60 * 1000,
        recentTransactionCount: 5,
        isOffHours: false,
        isWeekend: false,
        isNewAccount: false,
        isRapidSequence: false,
      });

      expect(score.riskLevel).toBe('LOW');
      expect(score.overallScore).toBeLessThan(25);
      expect(score.factors.length).toBeGreaterThan(0);
    });

    it('should score high-risk action (new account + large amount)', () => {
      const score = service.scoreAction('transfer_large', 'user_2', {
        amount: BigInt('10000'),
        historicalAverage: BigInt('100'),
        timeOfDay: 2,
        accountAgeMs: 10 * 24 * 60 * 60 * 1000, // 10 days
        recentTransactionCount: 1,
        isOffHours: true,
        isWeekend: true,
        isNewAccount: true,
        isRapidSequence: false,
      });

      expect(score.riskLevel).toBe('HIGH');
      expect(score.overallScore).toBeGreaterThanOrEqual(50);
    });

    it('should score critical-risk action (multiple red flags)', () => {
      const score = service.scoreAction('emergency_disable', 'user_3', {
        amount: BigInt('50000'),
        historicalAverage: BigInt('1000'),
        timeOfDay: 3,
        accountAgeMs: 7 * 24 * 60 * 60 * 1000, // 7 days
        recentTransactionCount: 50,
        isOffHours: true,
        isWeekend: true,
        isNewAccount: true,
        isRapidSequence: true,
      });

      expect(score.riskLevel).toBe('CRITICAL');
      expect(score.overallScore).toBeGreaterThanOrEqual(75);
    });
  });

  describe('Risk Factors', () => {
    it('should include amount anomaly factor', () => {
      const score = service.scoreAction('transfer_large', 'user_1', {
        amount: BigInt('5000'),
        historicalAverage: BigInt('100'),
      });

      const amountFactor = score.factors.find((f) => f.name === 'amount_anomaly');
      expect(amountFactor).toBeDefined();
      expect(amountFactor?.value).toBeGreaterThan(0);
    });

    it('keeps malformed and oversized amount baselines explainable', () => {
      const score = service.scoreAction('transfer_large', 'user_1', {
        amount: BigInt(Number.MAX_SAFE_INTEGER) * 1000n,
        historicalAverage: 0n,
      });

      expect(score.factors.find((f) => f.name === 'amount_anomaly')).toBeUndefined();
      expect(score.factors.every((factor) => Number.isFinite(factor.value))).toBe(true);
    });

    it('should include temporal anomaly factor', () => {
      const score = service.scoreAction('transfer_large', 'user_1', {
        isOffHours: true,
        isWeekend: true,
      });

      const timeFactor = score.factors.find((f) => f.name === 'temporal_anomaly');
      expect(timeFactor).toBeDefined();
      expect(timeFactor?.value).toBeGreaterThan(0);
    });

    it('should include account maturity factor', () => {
      const score = service.scoreAction('transfer_large', 'user_1', {
        isNewAccount: true,
        accountAgeMs: 5 * 24 * 60 * 60 * 1000,
      });

      const maturityFactor = score.factors.find((f) => f.name === 'account_maturity');
      expect(maturityFactor).toBeDefined();
      expect(maturityFactor?.value).toBeGreaterThan(0);
    });

    it('should include activity frequency factor', () => {
      const score = service.scoreAction('transfer_large', 'user_1', {
        recentTransactionCount: 25,
        isRapidSequence: true,
      });

      const frequencyFactor = score.factors.find((f) => f.name === 'activity_frequency');
      expect(frequencyFactor).toBeDefined();
      expect(frequencyFactor?.value).toBeGreaterThan(0);
    });

    it('should include action type severity factor', () => {
      const score = service.scoreAction('permission_escalation', 'user_1', {});

      const actionFactor = score.factors.find((f) => f.name === 'action_type_severity');
      expect(actionFactor).toBeDefined();
      expect(actionFactor?.value).toBeGreaterThan(0);
    });
  });

  describe('Recommendations', () => {
    it('should provide recommendations for critical risk', () => {
      const score = service.scoreAction('emergency_disable', 'user_1', {
        isNewAccount: true,
        isRapidSequence: true,
      });

      expect(score.recommendations.some((r) => r.includes('Immediate review'))).toBe(true);
      expect(score.recommendations.some((r) => r.includes('2FA'))).toBe(true);
    });

    it('should provide recommendations for high risk', () => {
      const score = service.scoreAction('role_assignment', 'user_1', {
        amount: BigInt('1000'),
        historicalAverage: BigInt('100'),
      });

      expect(score.recommendations.some((r) => r.includes('verification'))).toBe(true);
    });

    it('should provide recommendations for low risk', () => {
      const score = service.scoreAction('export_data', 'user_1', {});

      expect(score.recommendations.some((r) => r.includes('standard'))).toBe(true);
    });
  });

  describe('Risk History & Metrics', () => {
    it('should track risk history per user', () => {
      service.scoreAction('transfer_large', 'user_1', { amount: BigInt('1000') });
      service.scoreAction('transfer_large', 'user_1', { amount: BigInt('2000') });
      service.scoreAction('transfer_large', 'user_2', { amount: BigInt('3000') });

      const user1History = service.getUserRiskHistory('user_1');
      expect(user1History.length).toBe(2);

      const user2History = service.getUserRiskHistory('user_2');
      expect(user2History.length).toBe(1);
    });

    it('should limit history retrieval', () => {
      for (let i = 0; i < 150; i++) {
        service.scoreAction('transfer_large', 'user_1', { amount: BigInt('1000') });
      }

      const history = service.getUserRiskHistory('user_1', 50);
      expect(history.length).toBe(50);
    });

    it('should calculate risk metrics', () => {
      service.scoreAction('transfer_large', 'user_1', {
        isNewAccount: true,
        isRapidSequence: true,
      });
      service.scoreAction('transfer_large', 'user_2', {
        isNewAccount: true,
      });
      service.scoreAction('export_data', 'user_3', {});

      const metrics = service.getRiskMetrics();

      expect(metrics.totalScored).toBe(3);
      expect(metrics.criticalCount).toBeGreaterThanOrEqual(0);
      expect(metrics.highCount).toBeGreaterThanOrEqual(0);
      expect(metrics.averageScore).toBeGreaterThanOrEqual(0);
    });
  });

  describe('Action Type Scoring', () => {
    it('should score different action types appropriately', () => {
      const largeTransferScore = service.scoreAction('transfer_large', 'user_1', {});
      const roleScore = service.scoreAction('role_assignment', 'user_1', {});
      const emergencyScore = service.scoreAction('emergency_disable', 'user_1', {});

      expect(emergencyScore.overallScore).toBeGreaterThanOrEqual(roleScore.overallScore);
      expect(roleScore.overallScore).toBeGreaterThanOrEqual(largeTransferScore.overallScore);
    });
  });

  describe('Explainability', () => {
    it('should provide clear factor explanations', () => {
      const score = service.scoreAction('transfer_large', 'user_1', {
        amount: BigInt('5000'),
        historicalAverage: BigInt('100'),
        isOffHours: true,
        isNewAccount: true,
      });

      for (const factor of score.factors) {
        expect(factor.explanation).toBeTruthy();
        expect(factor.explanation.length).toBeGreaterThan(0);
      }
    });

    it('should provide actionable recommendations', () => {
      const score = service.scoreAction('permission_escalation', 'user_1', {
        isNewAccount: true,
        isRapidSequence: true,
      });

      expect(score.recommendations.length).toBeGreaterThan(0);
      for (const rec of score.recommendations) {
        expect(rec.length).toBeGreaterThan(0);
      }
    });

    it('should include timestamp for audit trails', () => {
      const before = Date.now();
      const score = service.scoreAction('transfer_large', 'user_1', {});
      const after = Date.now();

      expect(score.timestamp).toBeGreaterThanOrEqual(before);
      expect(score.timestamp).toBeLessThanOrEqual(after);
    });
  });

  describe('Explainable Risk Scoring Governance (#736)', () => {
    const adminActor: RiskScoringActor = { id: 'admin-1', role: 'maintainer' };
    const auditorActor: RiskScoringActor = { id: 'ops-1', role: 'settlement_manager' };
    const investorActor: RiskScoringActor = { id: 'user_1', role: 'investor' };
    const otherInvestor: RiskScoringActor = { id: 'user_2', role: 'investor' };

    it('produces deterministic explanation digest, factor shares, and counterfactuals', () => {
      const score = service.evaluateAction({
        actionType: 'role_assignment',
        userId: 'user_1',
        context: {
          amount: 1000n,
          historicalAverage: 100n,
          isOffHours: true,
          isWeekend: true,
        },
      });

      expect(score.riskLevel).toBe('HIGH');
      expect(score.decision).toBe('REVIEW');
      expect(score.policyVersion).toBe(1);
      expect(score.explanationDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(score.explanationSummary).toContain('HIGH -> REVIEW');
      expect(score.counterfactuals && score.counterfactuals.length).toBeGreaterThan(0);

      // Factor share percentages sum to ~100%
      const shareSum = score.factors.reduce((sum, f) => sum + (f.contributionSharePercent ?? 0), 0);
      expect(shareSum).toBeGreaterThanOrEqual(99.5);
      expect(shareSum).toBeLessThanOrEqual(100.5);

      // Combined off-hours + weekend explanation mentions both
      const temporal = score.factors.find((f) => f.name === 'temporal_anomaly');
      expect(temporal?.explanation).toContain('off-hours');
      expect(temporal?.explanation).toContain('weekend');
    });

    it('preserves exact Soroban i128 precision for amounts above MAX_SAFE_INTEGER and validates SEP-23 StrKeys', () => {
      const base = (1n << 100n);
      const amount = base * 2n + (base / 2n); // exactly 2.50x
      const validG = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7));
      const validM = StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 9));

      const validScore = service.evaluateAction({
        actionType: 'transfer_large',
        userId: 'user_i128',
        context: { amount, historicalAverage: base, stellarAddress: validG },
      });

      const amountFactor = validScore.factors.find((f) => f.name === 'amount_anomaly');
      expect(amountFactor?.explanation).toContain('2.50x');
      const addrFactor = validScore.factors.find((f) => f.name === 'stellar_address_integrity');
      expect(addrFactor?.weightedContribution).toBe(0);

      // Valid SEP-23 muxed account (M...) also incurs 0 penalty
      const muxedScore = service.evaluateAction({
        actionType: 'transfer_large',
        userId: 'user_i128',
        context: { stellarAddress: validM },
      });
      expect(
        muxedScore.factors.find((f) => f.name === 'stellar_address_integrity')?.weightedContribution,
      ).toBe(0);

      // Malformed StrKey adds explicit risk factor
      const badAddrScore = service.evaluateAction({
        actionType: 'transfer_large',
        userId: 'user_i128',
        context: { stellarAddress: 'G' + 'A'.repeat(55) },
      });
      const badFactor = badAddrScore.factors.find((f) => f.name === 'stellar_address_integrity');
      expect(badFactor?.weightedContribution).toBe(25);
    });

    it('rejects malformed evaluation inputs without mutating metrics (failure path)', () => {
      expect(() =>
        service.evaluateAction({ actionType: '', userId: 'u1', context: {} }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.evaluateAction({
          actionType: 'transfer_large',
          userId: 'u1',
          context: { amount: -1n },
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.evaluateAction({
          actionType: 'transfer_large',
          userId: 'u1',
          context: { amount: I128_MAX + 1n },
        }),
      ).toThrow(BadRequestException);

      expect(() =>
        service.evaluateAction({
          actionType: 'transfer_large',
          userId: 'u1',
          context: { timeOfDay: 25 },
        }),
      ).toThrow(BadRequestException);

      expect(service.getRiskMetrics().totalScored).toBe(0);
    });

    it('deduplicates idempotent retries and rejects conflicting evaluationId reuse (retry path)', () => {
      const req = {
        evaluationId: 'eval-1',
        actionType: 'role_assignment',
        userId: 'user_retry',
        context: { amount: 1000n, historicalAverage: 100n },
      };

      const first = service.evaluateAction(req);
      expect(first.replayed).toBe(false);
      expect(service.getRiskMetrics().totalScored).toBe(1);

      const retry = service.evaluateAction(req);
      expect(retry.replayed).toBe(true);
      expect(retry.explanationDigest).toBe(first.explanationDigest);
      // Metrics and history must NOT double-count on idempotent retry
      expect(service.getRiskMetrics().totalScored).toBe(1);
      expect(service.getUserRiskHistory('user_retry')).toHaveLength(1);

      // Conflicting context under same evaluationId must fail with ConflictException
      expect(() =>
        service.evaluateAction({
          ...req,
          context: { amount: 2000n, historicalAverage: 100n },
        }),
      ).toThrow(ConflictException);
    });

    it('enforces authorization on history reads, policy changes, and manual review decisions', () => {
      const score = service.evaluateAction({
        evaluationId: 'eval-auth',
        actionType: 'emergency_disable',
        userId: 'user_1',
        context: { isNewAccount: true, isRapidSequence: true },
      });

      // Self and auditor can read history; unrelated investor cannot
      expect(service.getAuthorizedUserRiskHistory('user_1', investorActor)).toHaveLength(1);
      expect(service.getAuthorizedUserRiskHistory('user_1', auditorActor)).toHaveLength(1);
      expect(() => service.getAuthorizedUserRiskHistory('user_1', otherInvestor)).toThrow(ForbiddenException);

      // Only admin/maintainer can update policy or record manual review decisions
      expect(() =>
        service.updatePolicy({ thresholds: { medium: 20, high: 45, critical: 70 } }, auditorActor),
      ).toThrow(ForbiddenException);

      expect(() =>
        service.recordReviewDecision(score.assessmentId!, 'APPROVED', auditorActor, 'Not admin'),
      ).toThrow(ForbiddenException);

      const decision = service.recordReviewDecision(
        score.assessmentId!,
        'REJECTED',
        adminActor,
        'Confirmed anomalous sequence',
      );
      expect(decision.decision).toBe('REJECTED');
      expect(service.getReviewDecision(score.assessmentId!)?.actorId).toBe('admin-1');
    });

    it('supports versioned policy updates, rejects invalid thresholds, and rolls back cleanly', () => {
      // Non-monotonic thresholds rejected without corrupting live policy
      expect(() =>
        service.updatePolicy({ thresholds: { medium: 60, high: 50, critical: 75 } }, adminActor),
      ).toThrow(BadRequestException);
      expect(service.getActivePolicy().version).toBe(1);

      // Valid policy update increments version and affects subsequent scores
      const updated = service.updatePolicy(
        { thresholds: { medium: 20, high: 40, critical: 65 } },
        adminActor,
        'Tighten thresholds during incident',
      );
      expect(updated.version).toBe(2);
      expect(service.getActivePolicy().thresholds.critical).toBe(65);

      // Rollback restores exact v1 baseline in O(1)
      const rolledBack = service.rollbackPolicy(adminActor, 'Incident resolved');
      expect(rolledBack.version).toBe(1);
      expect(rolledBack.thresholds.critical).toBe(75);

      // Rolling back with empty snapshot stack fails cleanly
      expect(() => service.rollbackPolicy(adminActor)).toThrow(ConflictException);
    });
  });
});
