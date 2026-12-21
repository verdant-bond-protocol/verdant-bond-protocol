import { BadRequestException } from '@nestjs/common';

/**
 * Reserve sufficiency checks before coupon distributions (#762).
 *
 * A distribution must not be submitted when the reserves available for the
 * bond cannot cover the total coupon credits it would pay. The check is pure
 * so it can run before any on-chain invocation and is easy to test.
 */

export interface ReserveSufficiencyInput {
  bondId: number;
  periodIndex: number;
  /** Sum of coupon credits the distribution would pay, in minor units. */
  requiredCredits: bigint;
  /** Reserves available to cover coupons for this bond, in minor units. */
  availableReserves: bigint;
}

export interface ReserveSufficiencyResult {
  sufficient: boolean;
  shortfall: bigint;
  coverageBps: number;
}

export function evaluateReserveSufficiency(input: ReserveSufficiencyInput): ReserveSufficiencyResult {
  if (input.requiredCredits < 0n || input.availableReserves < 0n) {
    throw new BadRequestException({
      code: 'RESERVE_NEGATIVE_AMOUNT',
      message: 'requiredCredits and availableReserves must be non-negative',
    });
  }
  const shortfall = input.requiredCredits > input.availableReserves
    ? input.requiredCredits - input.availableReserves
    : 0n;
  const coverageBps =
    input.requiredCredits === 0n
      ? 10_000
      : Number((input.availableReserves * 10_000n) / input.requiredCredits);
  return { sufficient: shortfall === 0n, shortfall, coverageBps };
}

/** Throws when reserves cannot cover the distribution. Retry is safe once reserves are topped up. */
export function assertReserveSufficientForDistribution(input: ReserveSufficiencyInput): ReserveSufficiencyResult {
  const result = evaluateReserveSufficiency(input);
  if (!result.sufficient) {
    throw new BadRequestException({
      code: 'RESERVE_INSUFFICIENT_FOR_DISTRIBUTION',
      message:
        `Cannot distribute coupon for bond ${input.bondId} period ${input.periodIndex}: ` +
        `reserves ${input.availableReserves} cover ${result.coverageBps} bps of ${input.requiredCredits}; ` +
        `shortfall ${result.shortfall}.`,
      shortfall: result.shortfall.toString(),
      coverageBps: result.coverageBps,
    });
  }
  return result;
}

/** Sums per-holder credit amounts, rejecting negative entries. */
export function sumRequiredCredits(perHolderCredits: bigint[]): bigint {
  let total = 0n;
  for (const credit of perHolderCredits) {
    if (credit < 0n) {
      throw new BadRequestException({
        code: 'RESERVE_NEGATIVE_AMOUNT',
        message: 'per-holder credits must be non-negative',
      });
    }
    total += credit;
  }
  return total;
}
