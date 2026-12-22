/**
 * Bond maturity preview with principal and accrued coupon breakdown (#608).
 *
 * Answers "what do I get at maturity, and can I redeem now?" for one holder,
 * from the same on-chain values `redeem` and `claim_credits` use:
 *
 *   principal       tokens x face_value, in quote-asset minor units — exactly
 *                   the payout `bond-issuer::redeem` transfers.
 *   accrued coupon  credits already distributed to the holder but not claimed
 *                   (`claimable_credit_details`), itemised per period and
 *                   grouped by credit type. Coupons are performance-based
 *                   carbon/biodiversity credits, so no future amount is
 *                   projected: undistributed periods are listed as pending
 *                   with no amount.
 *
 * Financial invariants:
 *   - Principal and coupon are different units and are never summed.
 *   - Every amount is an integer (bigint) string; no floating point.
 *   - sum(byCreditType) == sum(periods) == totalCredits.
 *   - Coupon claims are independent of redemption: a partial redemption
 *     changes principal only.
 *
 * Pure: no I/O, `nowSeconds` injected. See docs/bond-maturity-preview.md.
 */

import { createHash } from 'crypto';

export const MATURITY_PREVIEW_VERSION = 1;
const I128_MAX = (1n << 127n) - 1n;
const NON_NEGATIVE_INTEGER = /^(0|[1-9][0-9]*)$/;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

export interface ClaimableCouponLine {
  periodIndex: number;
  reportId: number;
  startTime: number;
  endTime: number;
  creditType: string;
  amount: string;
}

/** On-chain period state for coupon schedule index i; null when not yet created. */
export interface PeriodState {
  periodIndex: number;
  distributed: boolean;
}

export interface MaturityPreviewInput {
  bondId: number;
  holder: string;
  /** Quote-asset minor units per bond token. */
  faceValuePerToken: string;
  /** Unix seconds. */
  maturityDate: number;
  status: 'Active' | 'Matured' | 'Defaulted' | string;
  /** Coupon dates, unix seconds; index i is coupon period i. */
  couponSchedule: number[];
  holderBalance: string;
  /** Tokens to redeem; defaults to the full balance. */
  redeemAmount?: string;
  redemptionPool: string;
  claimable: ClaimableCouponLine[];
  /** Aligned with couponSchedule. */
  periods: Array<PeriodState | null>;
  nowSeconds: number;
}

export type RedemptionBlockerCode =
  | 'BOND_DEFAULTED'
  | 'NOT_MATURED'
  | 'MATURITY_NOT_FINALIZED'
  | 'ZERO_BALANCE'
  | 'REDEMPTION_UNDERFUNDED'
  | 'PAYOUT_OVERFLOW';

export interface RedemptionBlocker {
  code: RedemptionBlockerCode;
  message: string;
}

export interface PendingCouponPeriod {
  periodIndex: number;
  scheduledAt: string;
  /** SCHEDULED: date not reached. AWAITING_DISTRIBUTION: date passed, not yet distributed. */
  status: 'SCHEDULED' | 'AWAITING_DISTRIBUTION';
}

export interface MaturityPreview {
  version: number;
  bondId: number;
  holder: string;
  asOf: string;
  maturity: {
    date: string;
    timestamp: number;
    reached: boolean;
    /** `mature_bond` has run; required before `redeem`. */
    finalized: boolean;
    secondsRemaining: number;
  };
  principal: {
    holderBalance: string;
    tokens: string;
    faceValuePerToken: string;
    /** Quote-asset minor units. */
    amountMinor: string;
    remainingTokensAfter: string;
  };
  accruedCoupon: {
    /** Credit units (not quote asset). */
    totalCredits: string;
    byCreditType: Array<{ creditType: string; amount: string }>;
    periods: ClaimableCouponLine[];
  };
  pendingCoupons: PendingCouponPeriod[];
  redemption: {
    redeemable: boolean;
    blockers: RedemptionBlocker[];
    poolBalanceMinor: string;
    poolCoversPayout: boolean;
  };
  /** sha256 over everything except asOf and secondsRemaining. */
  previewHash: string;
}

export class MaturityPreviewInputError extends Error {
  constructor(
    readonly code: 'INVALID_PREVIEW_INPUT' | 'AMOUNT_EXCEEDS_BALANCE',
    message: string,
  ) {
    super(message);
    this.name = 'MaturityPreviewInputError';
  }
}

function requireInteger(field: string, value: string, pattern = NON_NEGATIVE_INTEGER): bigint {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new MaturityPreviewInputError('INVALID_PREVIEW_INPUT', `${field} must be a ${pattern === POSITIVE_INTEGER ? 'positive' : 'non-negative'} integer string`);
  }
  return BigInt(value);
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

export function buildMaturityPreview(input: MaturityPreviewInput): MaturityPreview {
  if (!Number.isSafeInteger(input.maturityDate) || input.maturityDate <= 0) {
    throw new MaturityPreviewInputError('INVALID_PREVIEW_INPUT', 'maturityDate must be positive unix seconds');
  }
  const face = requireInteger('faceValuePerToken', input.faceValuePerToken);
  const balance = requireInteger('holderBalance', input.holderBalance);
  const pool = requireInteger('redemptionPool', input.redemptionPool);
  const tokens =
    input.redeemAmount === undefined ? balance : requireInteger('amount', input.redeemAmount, POSITIVE_INTEGER);
  if (tokens > balance) {
    throw new MaturityPreviewInputError(
      'AMOUNT_EXCEEDS_BALANCE',
      `amount ${tokens} exceeds the holder balance of ${balance}`,
    );
  }

  const payout = tokens * face;
  const now = input.nowSeconds;
  const reached = now >= input.maturityDate;
  const finalized = input.status === 'Matured';

  const blockers: RedemptionBlocker[] = [];
  if (input.status === 'Defaulted') {
    blockers.push({ code: 'BOND_DEFAULTED', message: 'Bond is in default; recovery follows the default waterfall, not redemption' });
  } else if (!reached && !finalized) {
    blockers.push({ code: 'NOT_MATURED', message: `Bond matures at ${iso(input.maturityDate)}` });
  } else if (!finalized) {
    blockers.push({
      code: 'MATURITY_NOT_FINALIZED',
      message: 'Maturity date has passed but mature_bond has not been executed yet',
    });
  }
  if (tokens === 0n) {
    blockers.push({ code: 'ZERO_BALANCE', message: 'Holder has no tokens to redeem' });
  }
  if (payout > I128_MAX) {
    blockers.push({ code: 'PAYOUT_OVERFLOW', message: 'Payout exceeds the on-chain i128 range; redeem in smaller amounts' });
  }
  const poolCoversPayout = pool >= payout;
  if (!poolCoversPayout) {
    blockers.push({
      code: 'REDEMPTION_UNDERFUNDED',
      message: `Redemption pool holds ${pool} but this payout needs ${payout}`,
    });
  }

  const periods = [...input.claimable]
    .map((line) => ({ ...line, amount: requireInteger('claimable amount', line.amount).toString() }))
    .sort((a, b) => a.periodIndex - b.periodIndex || a.reportId - b.reportId || a.creditType.localeCompare(b.creditType));
  const byType = new Map<string, bigint>();
  let totalCredits = 0n;
  for (const line of periods) {
    const amount = BigInt(line.amount);
    byType.set(line.creditType, (byType.get(line.creditType) ?? 0n) + amount);
    totalCredits += amount;
  }

  const pendingCoupons: PendingCouponPeriod[] = [];
  input.couponSchedule.forEach((scheduledAt, periodIndex) => {
    const state = input.periods[periodIndex];
    if (state?.distributed) return;
    pendingCoupons.push({
      periodIndex,
      scheduledAt: iso(scheduledAt),
      status: scheduledAt <= now ? 'AWAITING_DISTRIBUTION' : 'SCHEDULED',
    });
  });

  const body = {
    version: MATURITY_PREVIEW_VERSION,
    bondId: input.bondId,
    holder: input.holder,
    maturity: { date: iso(input.maturityDate), timestamp: input.maturityDate, reached, finalized },
    principal: {
      holderBalance: balance.toString(),
      tokens: tokens.toString(),
      faceValuePerToken: face.toString(),
      amountMinor: payout.toString(),
      remainingTokensAfter: (balance - tokens).toString(),
    },
    accruedCoupon: {
      totalCredits: totalCredits.toString(),
      byCreditType: [...byType.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([creditType, amount]) => ({ creditType, amount: amount.toString() })),
      periods,
    },
    pendingCoupons,
    redemption: {
      redeemable: blockers.length === 0,
      blockers,
      poolBalanceMinor: pool.toString(),
      poolCoversPayout,
    },
  };
  const previewHash = createHash('sha256').update(JSON.stringify(body)).digest('hex');

  return {
    ...body,
    asOf: iso(now),
    maturity: { ...body.maturity, secondsRemaining: Math.max(0, input.maturityDate - now) },
    previewHash,
  };
}
