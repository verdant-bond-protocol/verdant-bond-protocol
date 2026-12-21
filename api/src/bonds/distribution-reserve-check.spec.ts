import { BadRequestException } from '@nestjs/common';
import {
  assertReserveSufficientForDistribution,
  evaluateReserveSufficiency,
  sumRequiredCredits,
} from './distribution-reserve-check';

const base = { bondId: 7, periodIndex: 2 };

describe('distribution reserve sufficiency (#762)', () => {
  it('passes when reserves exactly cover the required credits', () => {
    const r = evaluateReserveSufficiency({ ...base, requiredCredits: 100n, availableReserves: 100n });
    expect(r).toEqual({ sufficient: true, shortfall: 0n, coverageBps: 10_000 });
  });

  it('passes when reserves exceed the required credits', () => {
    expect(evaluateReserveSufficiency({ ...base, requiredCredits: 100n, availableReserves: 250n }).sufficient).toBe(true);
  });

  it('reports the shortfall and coverage when reserves are short', () => {
    const r = evaluateReserveSufficiency({ ...base, requiredCredits: 1000n, availableReserves: 250n });
    expect(r.sufficient).toBe(false);
    expect(r.shortfall).toBe(750n);
    expect(r.coverageBps).toBe(2500);
  });

  it('treats zero required credits as fully covered', () => {
    expect(evaluateReserveSufficiency({ ...base, requiredCredits: 0n, availableReserves: 0n }).coverageBps).toBe(10_000);
  });

  it('throws BadRequestException with a stable code on shortfall', () => {
    try {
      assertReserveSufficientForDistribution({ ...base, requiredCredits: 10n, availableReserves: 9n });
      throw new Error('expected throw');
    } catch (err: any) {
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse().code).toBe('RESERVE_INSUFFICIENT_FOR_DISTRIBUTION');
      expect(err.getResponse().shortfall).toBe('1');
    }
  });

  it('rejects negative amounts', () => {
    expect(() => evaluateReserveSufficiency({ ...base, requiredCredits: -1n, availableReserves: 0n })).toThrow(
      BadRequestException,
    );
  });

  it('sums per-holder credits and rejects negatives', () => {
    expect(sumRequiredCredits([1n, 2n, 3n])).toBe(6n);
    expect(() => sumRequiredCredits([1n, -2n])).toThrow(BadRequestException);
  });
});
