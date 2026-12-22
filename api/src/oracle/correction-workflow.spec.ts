import {
  allocateTrueUp,
  BPS_DENOMINATOR,
  buildLegs,
  buildReversalLegs,
  checkCorrectionChain,
  CorrectionWorkflowError,
  deriveStatus,
  retryableLegs,
  TrueUpLeg,
  TrueUpTarget,
  validateTrueUpTargets,
} from './correction-workflow';

/** Deterministic PRNG so property runs are reproducible. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

function randomTargets(rand: () => number): TrueUpTarget[] {
  const n = 1 + Math.floor(rand() * 7);
  const cuts = new Set<number>();
  while (cuts.size < n - 1) cuts.add(1 + Math.floor(rand() * (BPS_DENOMINATOR - 1)));
  const points = [0, ...[...cuts].sort((a, b) => a - b), BPS_DENOMINATOR];
  return points.slice(1).map((p, i) => ({ bondId: i + 1, periodIndex: i % 3, shareBps: p - points[i] }));
}

const leg = (status: TrueUpLeg['status'], amount = '10'): TrueUpLeg => ({
  legId: `l-${status}-${amount}`,
  bondId: 1,
  periodIndex: 0,
  amount,
  status,
  attempts: 1,
});

describe('Oracle correction workflow core (#607)', () => {
  describe('allocateTrueUp', () => {
    it('conserves the delta exactly and stays within 1 unit of each exact share (property, 500 runs)', () => {
      const rand = rng(607);
      for (let run = 0; run < 500; run++) {
        const targets = randomTargets(rand);
        const magnitude = BigInt(Math.floor(rand() * 1e12));
        const delta = rand() < 0.5 ? -magnitude : magnitude;
        const allocation = allocateTrueUp(delta, targets);
        const sum = allocation.reduce((s, a) => s + a.amount, 0n);
        expect(sum).toBe(delta);
        for (const a of allocation) {
          const exactTimesDenom = delta * BigInt(a.shareBps);
          const diff = a.amount * BigInt(BPS_DENOMINATOR) - exactTimesDenom;
          expect(diff < 0n ? -diff : diff).toBeLessThan(BigInt(BPS_DENOMINATOR));
          // Sign is preserved: no leg moves credits against the correction.
          expect(delta >= 0n ? a.amount >= 0n : a.amount <= 0n).toBe(true);
        }
      }
    });

    it('breaks remainder ties by input order (deterministic)', () => {
      const targets = [
        { bondId: 1, periodIndex: 0, shareBps: 5_000 },
        { bondId: 2, periodIndex: 0, shareBps: 5_000 },
      ];
      expect(allocateTrueUp(1n, targets).map((a) => a.amount)).toEqual([1n, 0n]);
      expect(allocateTrueUp(-1n, targets).map((a) => a.amount)).toEqual([-1n, 0n]);
    });

    it('handles amounts beyond Number precision', () => {
      const big = 2n ** 100n + 7n;
      const out = allocateTrueUp(big, [
        { bondId: 1, periodIndex: 0, shareBps: 1 },
        { bondId: 2, periodIndex: 0, shareBps: 9_999 },
      ]);
      expect(out[0].amount + out[1].amount).toBe(big);
    });
  });

  describe('validateTrueUpTargets', () => {
    it.each([
      [[]],
      [[{ bondId: 1, periodIndex: 0, shareBps: 9_999 }]],
      [[{ bondId: 1.5, periodIndex: 0, shareBps: 10_000 }]],
      [[{ bondId: 1, periodIndex: -1, shareBps: 10_000 }]],
      [[{ bondId: 1, periodIndex: 0, shareBps: 0 }, { bondId: 2, periodIndex: 0, shareBps: 10_000 }]],
      [Array.from({ length: 51 }, (_, i) => ({ bondId: i + 1, periodIndex: 0, shareBps: 1 }))],
    ])('rejects %j', (targets) => {
      expect(() => validateTrueUpTargets(targets as TrueUpTarget[])).toThrow(CorrectionWorkflowError);
    });
  });

  describe('legs and status', () => {
    it('drops zero-amount legs and numbers the rest', () => {
      const legs = buildLegs('c1', 1n, [
        { bondId: 1, periodIndex: 0, shareBps: 5_000 },
        { bondId: 2, periodIndex: 0, shareBps: 5_000 },
      ]);
      expect(legs).toEqual([
        { legId: 'c1:leg-1', bondId: 1, periodIndex: 0, amount: '1', status: 'PENDING', attempts: 0 },
      ]);
    });

    it('derives status from legs', () => {
      expect(deriveStatus({ compensate: false, delta: 5n, legs: [] })).toBe('COMPLETED');
      expect(deriveStatus({ compensate: true, delta: 0n, legs: [] })).toBe('COMPLETED');
      expect(deriveStatus({ compensate: true, delta: 5n, legs: [] })).toBe('PENDING_TARGETS');
      expect(deriveStatus({ compensate: true, delta: 5n, legs: [leg('APPLIED'), leg('FAILED')] })).toBe('TRUE_UP_PENDING');
      expect(deriveStatus({ compensate: true, delta: 5n, legs: [leg('APPLIED'), leg('CANCELLED')] })).toBe('COMPLETED');
    });

    it('never retries applied or cancelled legs', () => {
      expect(retryableLegs([leg('APPLIED'), leg('CANCELLED'), leg('FAILED'), leg('PENDING')]).map((l) => l.status)).toEqual([
        'FAILED',
        'PENDING',
      ]);
    });

    it('reversal legs negate only what reached the chain', () => {
      const rev = buildReversalLegs('r1', [leg('APPLIED', '7'), leg('FAILED', '3'), leg('APPLIED', '-2')]);
      expect(rev.map((l) => l.amount)).toEqual(['-7', '2']);
      expect(rev.every((l) => l.status === 'PENDING' && l.attempts === 0)).toBe(true);
    });
  });

  describe('checkCorrectionChain', () => {
    const chain = [
      {
        correctionId: 'c1',
        kind: 'CORRECTION' as const,
        originalCarbonSequestered: '100',
        correctedCarbonSequestered: '150',
        carbonDelta: '50',
        status: 'COMPLETED' as const,
        legs: [leg('APPLIED', '30'), leg('APPLIED', '20')],
      },
      {
        correctionId: 'c2',
        kind: 'CORRECTION' as const,
        originalCarbonSequestered: '150',
        correctedCarbonSequestered: '120',
        carbonDelta: '-30',
        status: 'TRUE_UP_PENDING' as const,
        legs: [leg('APPLIED', '-10'), leg('FAILED', '-20')],
      },
    ];

    it('holds for a well-formed chain and reports applied vs scheduled totals', () => {
      expect(checkCorrectionChain('100', chain)).toEqual({
        ok: true,
        violations: [],
        effectiveCarbon: '120',
        appliedTrueUp: '40',
        scheduledTrueUp: '20',
      });
    });

    it('detects a broken link, a wrong delta and legs that do not sum to the delta', () => {
      const broken = JSON.parse(JSON.stringify(chain));
      broken[1].originalCarbonSequestered = '100';
      broken[0].carbonDelta = '49';
      broken[0].legs[0].amount = '31';
      const result = checkCorrectionChain('100', broken);
      expect(result.ok).toBe(false);
      expect(result.violations).toEqual([
        'c1: carbonDelta 49 != 50',
        'c1: true-up legs sum to 51, expected 49',
        'c2: starts from 100 but the effective value was 150',
        'c2: carbonDelta -30 != 20',
      ]);
    });

    it('accepts a reversed correction whose unapplied legs were cancelled', () => {
      const reversed = [
        { ...chain[1], originalCarbonSequestered: '100', status: 'REVERSED' as const, legs: [leg('APPLIED', '-10'), leg('CANCELLED', '-20')] },
        {
          correctionId: 'r1',
          kind: 'REVERSAL' as const,
          originalCarbonSequestered: '120',
          correctedCarbonSequestered: '100',
          carbonDelta: '-20',
          status: 'COMPLETED' as const,
          legs: [leg('APPLIED', '10')],
        },
      ];
      reversed[0].correctedCarbonSequestered = '120';
      reversed[0].carbonDelta = '20';
      const result = checkCorrectionChain('100', reversed);
      expect(result.ok).toBe(true);
      expect(result.effectiveCarbon).toBe('100');
      expect(result.appliedTrueUp).toBe('0'); // net on-chain effect of a fully compensated reversal
    });
  });
});
