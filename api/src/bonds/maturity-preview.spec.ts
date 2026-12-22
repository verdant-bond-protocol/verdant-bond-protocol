import { BadRequestException, ForbiddenException, ServiceUnavailableException } from '@nestjs/common';
import { Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { Permission, Role } from '../auth/rbac';
import { ContractException } from '../stellar/contract-errors';
import { buildMaturityPreview, MaturityPreviewInput, MaturityPreviewInputError } from './maturity-preview';
import { canPreviewHolder, MaturityPreviewService } from './maturity-preview.service';

const HOLDER = Keypair.random().publicKey();
const OTHER = Keypair.random().publicKey();
const MATURITY = 2_000_000_000; // 2033-05-18
const BEFORE = MATURITY - 86_400;
const AFTER = MATURITY + 60;

function input(overrides: Partial<MaturityPreviewInput> = {}): MaturityPreviewInput {
  return {
    bondId: 7,
    holder: HOLDER,
    faceValuePerToken: '1000000',
    maturityDate: MATURITY,
    status: 'Matured',
    couponSchedule: [MATURITY - 3 * 86_400, MATURITY - 2 * 86_400, MATURITY - 100],
    holderBalance: '250',
    redemptionPool: '1000000000',
    claimable: [
      { periodIndex: 1, reportId: 12, startTime: 1, endTime: 2, creditType: 'Carbon', amount: '40' },
      { periodIndex: 0, reportId: 11, startTime: 0, endTime: 1, creditType: 'Carbon', amount: '25' },
      { periodIndex: 1, reportId: 12, startTime: 1, endTime: 2, creditType: 'Biodiversity', amount: '5' },
    ],
    periods: [
      { periodIndex: 0, distributed: true },
      { periodIndex: 1, distributed: true },
      null,
    ],
    nowSeconds: AFTER,
    ...overrides,
  };
}

describe('Bond maturity preview (#608)', () => {
  describe('buildMaturityPreview (pure)', () => {
    it('breaks down principal and accrued coupon for a redeemable matured bond (normal path)', () => {
      const p = buildMaturityPreview(input());
      expect(p.principal).toEqual({
        holderBalance: '250',
        tokens: '250',
        faceValuePerToken: '1000000',
        amountMinor: '250000000',
        remainingTokensAfter: '0',
      });
      expect(p.accruedCoupon.totalCredits).toBe('70');
      expect(p.accruedCoupon.byCreditType).toEqual([
        { creditType: 'Biodiversity', amount: '5' },
        { creditType: 'Carbon', amount: '65' },
      ]);
      expect(p.accruedCoupon.periods.map((l) => [l.periodIndex, l.creditType])).toEqual([
        [0, 'Carbon'],
        [1, 'Biodiversity'],
        [1, 'Carbon'],
      ]);
      expect(p.pendingCoupons).toEqual([
        { periodIndex: 2, scheduledAt: new Date((MATURITY - 100) * 1000).toISOString(), status: 'AWAITING_DISTRIBUTION' },
      ]);
      expect(p.redemption).toEqual({ redeemable: true, blockers: [], poolBalanceMinor: '1000000000', poolCoversPayout: true });
      expect(p.maturity).toMatchObject({ reached: true, finalized: true, secondsRemaining: 0 });
    });

    it('keeps the coupon totals internally consistent (financial invariant)', () => {
      const p = buildMaturityPreview(input());
      const sumTypes = p.accruedCoupon.byCreditType.reduce((s, t) => s + BigInt(t.amount), 0n);
      const sumPeriods = p.accruedCoupon.periods.reduce((s, l) => s + BigInt(l.amount), 0n);
      expect(sumTypes).toBe(BigInt(p.accruedCoupon.totalCredits));
      expect(sumPeriods).toBe(BigInt(p.accruedCoupon.totalCredits));
      // Principal (quote asset) and coupon (credits) are never summed into one figure.
      expect(JSON.stringify(p)).not.toMatch(/"total(Minor|Value|Payout)"/);
    });

    it('previews a partial redemption without touching coupon entitlement', () => {
      const full = buildMaturityPreview(input());
      const partial = buildMaturityPreview(input({ redeemAmount: '100' }));
      expect(partial.principal).toMatchObject({ tokens: '100', amountMinor: '100000000', remainingTokensAfter: '150' });
      expect(partial.accruedCoupon).toEqual(full.accruedCoupon);
    });

    it('is deterministic: same chain state, different clock -> same previewHash (retry path)', () => {
      const a = buildMaturityPreview(input({ nowSeconds: AFTER }));
      const b = buildMaturityPreview(input({ nowSeconds: AFTER + 30 }));
      expect(a.asOf).not.toBe(b.asOf);
      expect(a.previewHash).toBe(b.previewHash);
      expect(buildMaturityPreview(input({ holderBalance: '251' })).previewHash).not.toBe(a.previewHash);
    });

    it('handles values beyond Number precision without loss', () => {
      const p = buildMaturityPreview(input({ holderBalance: '9007199254740993', faceValuePerToken: '3', redemptionPool: '0' }));
      expect(p.principal.amountMinor).toBe('27021597764222979');
    });

    describe('redemption blockers (failure paths)', () => {
      const codes = (o: Partial<MaturityPreviewInput>) => buildMaturityPreview(input(o)).redemption.blockers.map((b) => b.code);

      it('before maturity: NOT_MATURED, with time remaining and future coupons SCHEDULED', () => {
        const p = buildMaturityPreview(input({ status: 'Active', nowSeconds: BEFORE, periods: [null, null, null] }));
        expect(p.redemption.blockers.map((b) => b.code)).toEqual(['NOT_MATURED']);
        expect(p.maturity.secondsRemaining).toBe(86_400);
        // Coupon dates already passed are awaiting distribution even before maturity.
        expect(p.pendingCoupons.map((c) => c.status)).toEqual(['AWAITING_DISTRIBUTION', 'AWAITING_DISTRIBUTION', 'SCHEDULED']);
      });

      it('past maturity but not finalized: MATURITY_NOT_FINALIZED', () => {
        expect(codes({ status: 'Active' })).toEqual(['MATURITY_NOT_FINALIZED']);
      });

      it('defaulted bond: BOND_DEFAULTED', () => {
        expect(codes({ status: 'Defaulted' })).toEqual(['BOND_DEFAULTED']);
      });

      it('empty position: ZERO_BALANCE, still showing unclaimed coupons', () => {
        const p = buildMaturityPreview(input({ holderBalance: '0' }));
        expect(p.redemption.blockers.map((b) => b.code)).toEqual(['ZERO_BALANCE']);
        expect(p.accruedCoupon.totalCredits).toBe('70');
      });

      it('underfunded pool: REDEMPTION_UNDERFUNDED with the shortfall', () => {
        const p = buildMaturityPreview(input({ redemptionPool: '249999999' }));
        expect(p.redemption.blockers).toEqual([
          expect.objectContaining({ code: 'REDEMPTION_UNDERFUNDED', message: expect.stringContaining('250000000') }),
        ]);
        expect(p.redemption.poolCoversPayout).toBe(false);
      });

      it('payout beyond i128: PAYOUT_OVERFLOW', () => {
        expect(codes({ holderBalance: (2n ** 126n).toString(), faceValuePerToken: '4', redemptionPool: (2n ** 130n).toString() })).toEqual([
          'PAYOUT_OVERFLOW',
        ]);
      });
    });

    it.each([
      ['amount above balance', { redeemAmount: '251' }, 'AMOUNT_EXCEEDS_BALANCE'],
      ['zero amount', { redeemAmount: '0' }, 'INVALID_PREVIEW_INPUT'],
      ['fractional amount', { redeemAmount: '1.5' }, 'INVALID_PREVIEW_INPUT'],
      ['negative balance from chain', { holderBalance: '-1' }, 'INVALID_PREVIEW_INPUT'],
      ['bad maturity', { maturityDate: 0 }, 'INVALID_PREVIEW_INPUT'],
    ])('rejects %s', (_label, overrides, code) => {
      expect(() => buildMaturityPreview(input(overrides as any))).toThrow(
        expect.objectContaining({ code }) as unknown as MaturityPreviewInputError,
      );
    });
  });

  describe('authorization', () => {
    it('lets holders preview themselves and auditors/maintainers preview anyone', () => {
      expect(canPreviewHolder({ walletAddress: HOLDER }, HOLDER)).toBe(true);
      expect(canPreviewHolder({ walletAddress: OTHER, roles: [Role.INVESTOR] }, HOLDER)).toBe(false);
      expect(canPreviewHolder({ walletAddress: OTHER, permissions: [Permission.EXPORT_BOND] }, HOLDER)).toBe(true);
      expect(canPreviewHolder({ walletAddress: OTHER, roles: [Role.MAINTAINER] }, HOLDER)).toBe(true);
      expect(canPreviewHolder(undefined, HOLDER)).toBe(false);
      expect(canPreviewHolder({ roles: [Role.MAINTAINER] }, HOLDER)).toBe(false);
    });
  });

  describe('MaturityPreviewService', () => {
    let simulateCall: jest.Mock;
    let bondsService: { findOne: jest.Mock; getClaimableCreditDetails: jest.Mock };
    let service: MaturityPreviewService;
    const NOW = new Date(AFTER * 1000);

    beforeEach(() => {
      bondsService = {
        findOne: jest.fn().mockResolvedValue({
          id: 7,
          faceValue: '1000000',
          maturityDate: MATURITY,
          couponSchedule: [String(MATURITY - 3 * 86_400), String(MATURITY - 100)],
          status: 'Active',
        }),
        getClaimableCreditDetails: jest.fn().mockResolvedValue({
          bondId: 7,
          address: HOLDER,
          total: '25',
          details: [{ periodIndex: 0, reportId: 11, startTime: 0, endTime: 1, creditType: 'Carbon', amount: '25' }],
        }),
      };
      simulateCall = jest.fn(async ({ method, args }: { method: string; args: any[] }) => {
        switch (method) {
          case 'get_bond_state':
            return xdr.ScVal.scvVec([nativeToScVal(250n, { type: 'i128' }), nativeToScVal('Matured', { type: 'symbol' })]);
          case 'get_holder_balance':
            return nativeToScVal(250n, { type: 'i128' });
          case 'get_redemption_pool':
            return nativeToScVal(10n ** 12n, { type: 'i128' });
          case 'get_period_info': {
            const index = args[1].u32();
            if (index === 1) throw new ContractException('BOND_NOT_FOUND', 'period not opened');
            return xdr.ScVal.scvVec([
              nativeToScVal(index, { type: 'u32' }),
              nativeToScVal(0, { type: 'u64' }),
              nativeToScVal(0, { type: 'u64' }),
              nativeToScVal(0, { type: 'i128' }),
              xdr.ScVal.scvBool(true),
              nativeToScVal(11, { type: 'u64' }),
              nativeToScVal(0, { type: 'i128' }),
            ]);
          }
          default:
            throw new Error(`unexpected ${method}`);
        }
      });
      service = new MaturityPreviewService(
        bondsService as any,
        { simulateCall } as any,
        { getBondIssuerAddress: () => 'CISSUER', getCouponEngineAddress: () => 'CENGINE' } as any,
      );
    });

    it('assembles a preview from fresh chain state (normal path)', async () => {
      const p = await service.preview(7, { holder: HOLDER }, { walletAddress: HOLDER }, NOW);
      expect(p.maturity.finalized).toBe(true); // fresh state wins over the cached 'Active'
      expect(p.principal.amountMinor).toBe('250000000');
      expect(p.accruedCoupon.totalCredits).toBe('25');
      expect(p.pendingCoupons.map((c) => c.periodIndex)).toEqual([1]); // never-opened period is pending
      expect(p.redemption.redeemable).toBe(true);
    });

    it('retries transient RPC failures and then succeeds (retry path)', async () => {
      const original = simulateCall.getMockImplementation()!;
      let failures = 2;
      simulateCall.mockImplementation(async (call: any) => {
        if (call.method === 'get_holder_balance' && failures-- > 0) throw new Error('socket hang up');
        return original(call);
      });
      const p = await service.preview(7, { holder: HOLDER }, { walletAddress: HOLDER }, NOW);
      expect(p.principal.holderBalance).toBe('250');
      expect(simulateCall.mock.calls.filter((c) => c[0].method === 'get_holder_balance')).toHaveLength(3);
    });

    it('fails closed with a retryable 503 instead of reporting zero accrued credits', async () => {
      bondsService.getClaimableCreditDetails.mockRejectedValue(new Error('503 Service Unavailable'));
      await expect(service.preview(7, { holder: HOLDER }, { walletAddress: HOLDER }, NOW)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(bondsService.getClaimableCreditDetails).toHaveBeenCalledTimes(3);
    });

    it('surfaces contract errors immediately without retrying', async () => {
      bondsService.findOne.mockRejectedValue(new ContractException('BOND_NOT_FOUND', 'Bond 7 not found'));
      await expect(service.preview(7, { holder: HOLDER }, { walletAddress: HOLDER }, NOW)).rejects.toBeInstanceOf(
        ContractException,
      );
      expect(bondsService.findOne).toHaveBeenCalledTimes(1);
    });

    it('maps invalid amounts to 400', async () => {
      await expect(service.preview(7, { holder: HOLDER, amount: '9999' }, { walletAddress: HOLDER }, NOW)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'AMOUNT_EXCEEDS_BALANCE' }),
      });
    });

    it('authorization path: rejects previewing another holder and malformed addresses', async () => {
      await expect(service.preview(7, { holder: HOLDER }, { walletAddress: OTHER }, NOW)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      await expect(service.preview(7, { holder: 'not-an-address' }, { walletAddress: HOLDER }, NOW)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(simulateCall).not.toHaveBeenCalled();
    });
  });
});
