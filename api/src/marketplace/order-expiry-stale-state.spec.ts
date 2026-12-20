import { Test } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { DexService } from './dex.service';
import { OrderStateService, VersionedOrderState } from './order-state.service';
import { OrderStatus } from './interfaces/marketplace.interface';
import { ContractService } from '../stellar/contract.service';
import { StellarService } from '../stellar/stellar.service';
import { NonceService } from '../common/services/nonce.service';
import { RedisService } from '../common/services/redis.service';
import { SigningKeyProvider } from '../common/services/signing-key.provider';
import { ConfigService } from '../config/config.service';
import { HolderIndexService } from '../bonds/holder-index.service';
import { FeatureFlagsService } from '../config/feature-flags.service';
import { EventLedgerService } from '../ledger/event-ledger.service';
import { InMemoryLedgerStore } from '../ledger/ledger.store';

class MemoryRedis {
  private readonly store = new Map<string, string>();
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async setEx(key: string, _ttl: number, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async cacheSet(key: string, _ttl: number, value: string): Promise<void> {
    this.store.set(key, value);
  }
  async del(key: string): Promise<void> {
    this.store.delete(key);
  }
  async delPattern(pattern: string): Promise<void> {
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) this.store.delete(key);
    }
  }
  async invalidateTag(): Promise<void> {}
}

describe('Secondary-market order expiry and stale-state rejection (#609)', () => {
  const SELLER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const BUYER = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWMY';
  const ADMIN = 'GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC222';
  const OTHER = 'GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD333';

  let redis: MemoryRedis;
  let ledger: EventLedgerService;
  let orderState: OrderStateService;
  let contractService: { simulateCall: jest.Mock; invokeContractMethod: jest.Mock };
  let dexService: DexService;

  const makeOrderScVal = (opts: {
    id: number;
    statusIndex?: number;
    amount?: bigint;
    price?: bigint;
    expiresAt: bigint;
  }) =>
    xdr.ScVal.scvVec([
      nativeToScVal(BigInt(opts.id), { type: 'u64' }),
      nativeToScVal(SELLER, { type: 'address' }),
      nativeToScVal(BigInt(1), { type: 'u64' }),
      nativeToScVal(opts.amount ?? 100n, { type: 'i128' }),
      nativeToScVal(opts.price ?? 10n, { type: 'i128' }),
      nativeToScVal('USDC', { type: 'symbol' }),
      xdr.ScVal.scvU32(opts.statusIndex ?? 0),
      nativeToScVal(BigInt(1700000000), { type: 'u64' }),
      nativeToScVal(opts.expiresAt, { type: 'u64' }),
    ]);

  beforeEach(async () => {
    redis = new MemoryRedis();
    ledger = new EventLedgerService(new InMemoryLedgerStore());
    orderState = new OrderStateService(redis as any, ledger);
    contractService = {
      simulateCall: jest.fn(),
      invokeContractMethod: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        DexService,
        { provide: ContractService, useValue: contractService },
        {
          provide: StellarService,
          useValue: {
            getKeypairFromSecret: jest.fn().mockReturnValue({ publicKey: () => ADMIN }),
          },
        },
        { provide: NonceService, useValue: { next: jest.fn().mockResolvedValue(0) } },
        { provide: RedisService, useValue: redis },
        { provide: SigningKeyProvider, useValue: { adminSecret: () => 'SADMIN' } },
        { provide: ConfigService, useValue: { getDexRouterAddress: () => 'CDEXROUTER' } },
        { provide: HolderIndexService, useValue: { recordTransfer: jest.fn() } },
        { provide: FeatureFlagsService, useValue: { isEnabled: () => true } },
        { provide: OrderStateService, useValue: orderState },
      ],
    }).compile();

    dexService = moduleRef.get(DexService);
  });

  it('normal path: executes purchase when order is active and expectedVersion/price match, advancing state version', async () => {
    const future = BigInt(Math.floor(Date.now() / 1000) + 3600);
    contractService.simulateCall.mockImplementation(({ method }) => {
      if (method === 'get_order') {
        return Promise.resolve(makeOrderScVal({ id: 1, amount: 100n, price: 10n, expiresAt: future }));
      }
      if (method === 'get_quote_balance') {
        return Promise.resolve(nativeToScVal(10_000n, { type: 'i128' }));
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });
    contractService.invokeContractMethod.mockResolvedValue({ transactionHash: 'tx-ok', successful: true });

    const initialState = await dexService.getOrderState(1);
    expect(initialState.version).toBe(0);

    const res = await dexService.buyBondTokens(
      {
        orderId: 1,
        amount: 25,
        maxPrice: 10,
        expectedVersion: 0,
        expectedPricePerToken: '10',
        expectedExpiresAt: new Date(Number(future) * 1000).toISOString(),
      },
      BUYER,
    );

    expect(res.transactionHash).toBe('tx-ok');
    const after = await orderState.getOrderState(1);
    expect(after.version).toBe(1);
    expect(after.status).toBe(OrderStatus.PartiallyFilled);
    expect(after.filledAmount).toBe('25');
  });

  it('expiry path: rejects expired orders on buy and refreshes stale Redis Open cache to Expired', async () => {
    const past = BigInt(Math.floor(Date.now() / 1000) - 30);
    await redis.setEx(
      'order:2',
      60,
      JSON.stringify({
        id: 2,
        seller: SELLER,
        bondId: 1,
        amount: '100',
        pricePerToken: '10',
        quoteAsset: 'USDC',
        status: OrderStatus.Open,
        createdAt: new Date(1700000000 * 1000).toISOString(),
        expiresAt: new Date(Number(past) * 1000).toISOString(),
      }),
    );

    const cachedView = await dexService.getOrder(2);
    expect(cachedView.status).toBe(OrderStatus.Expired);

    contractService.simulateCall.mockResolvedValue(
      makeOrderScVal({ id: 2, statusIndex: 0, expiresAt: past }),
    );
    await expect(
      dexService.buyBondTokens({ orderId: 2, amount: 10, maxPrice: 10 }, BUYER),
    ).rejects.toThrow(ConflictException);
    expect(contractService.invokeContractMethod).not.toHaveBeenCalled();
  });

  it('stale-state rejection: rejects mismatched expectedVersion, expectedPricePerToken, and expectedExpiresAt', async () => {
    const future = BigInt(Math.floor(Date.now() / 1000) + 3600);
    await orderState.syncOrderSnapshot(3, {
      expiresAt: Number(future) * 1000,
      pricePerToken: '10',
    });
    await orderState.transitionState(3, 0, OrderStatus.PartiallyFilled, '20');

    contractService.simulateCall.mockImplementation(({ method }) => {
      if (method === 'get_order') {
        return Promise.resolve(makeOrderScVal({ id: 3, amount: 80n, price: 10n, expiresAt: future }));
      }
      if (method === 'get_quote_balance') {
        return Promise.resolve(nativeToScVal(10_000n, { type: 'i128' }));
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });

    await expect(
      dexService.buyBondTokens({ orderId: 3, amount: 10, maxPrice: 10, expectedVersion: 0 }, BUYER),
    ).rejects.toThrow(ConflictException);

    await expect(
      dexService.buyBondTokens(
        { orderId: 3, amount: 10, maxPrice: 10, expectedPricePerToken: '9' },
        BUYER,
      ),
    ).rejects.toThrow(ConflictException);

    await expect(
      dexService.buyBondTokens(
        { orderId: 3, amount: 10, maxPrice: 10, expectedExpiresAt: '2020-01-01T00:00:00.000Z' },
        BUYER,
      ),
    ).rejects.toThrow(ConflictException);

    expect(contractService.invokeContractMethod).not.toHaveBeenCalled();
  });

  it('retry & recovery: expireOrder is idempotent on retry and failed on-chain settlement rolls back versioned state', async () => {
    const past = BigInt(Math.floor(Date.now() / 1000) - 120);
    contractService.simulateCall.mockResolvedValue(
      makeOrderScVal({ id: 4, statusIndex: 0, expiresAt: past }),
    );

    const first = await dexService.expireOrder(4, SELLER);
    const second = await dexService.expireOrder(4, SELLER);
    expect(first.status).toBe(OrderStatus.Expired);
    expect(second.status).toBe(OrderStatus.Expired);

    const events = await ledger.query({ subjectType: 'marketplace-order', subjectId: '4' });
    expect(events.filter((e) => e.type === 'order.expired')).toHaveLength(1);

    const future = BigInt(Math.floor(Date.now() / 1000) + 3600);
    contractService.simulateCall.mockImplementation(({ method }) => {
      if (method === 'get_order') {
        return Promise.resolve(makeOrderScVal({ id: 5, amount: 50n, price: 10n, expiresAt: future }));
      }
      if (method === 'get_quote_balance') {
        return Promise.resolve(nativeToScVal(10_000n, { type: 'i128' }));
      }
      return Promise.reject(new Error(`unexpected ${method}`));
    });
    contractService.invokeContractMethod.mockRejectedValueOnce(new Error('rpc timeout'));

    await expect(
      dexService.buyBondTokens({ orderId: 5, amount: 10, maxPrice: 10, expectedVersion: 0 }, BUYER),
    ).rejects.toThrow(BadRequestException);

    const rolledBack = await orderState.getOrderState(5);
    expect(rolledBack.status).toBe(OrderStatus.Open);
    expect(rolledBack.filledAmount).toBe('0');
    expect(rolledBack.version).toBe(2);
  });

  it('authorization & terminal guards: rejects unauthorized cancel/expire and transitions out of Expired/Filled', async () => {
    const past = BigInt(Math.floor(Date.now() / 1000) - 60);
    contractService.simulateCall.mockResolvedValue(
      makeOrderScVal({ id: 6, statusIndex: 0, expiresAt: past }),
    );

    await expect(dexService.cancelOrder(6, OTHER)).rejects.toThrow(ForbiddenException);
    await expect(dexService.expireOrder(6, OTHER)).rejects.toThrow(ForbiddenException);
    await expect(dexService.expireOrder(6, '')).rejects.toThrow(BadRequestException);

    const adminExpired = await dexService.expireOrder(6, ADMIN);
    expect(adminExpired.status).toBe(OrderStatus.Expired);

    const expiredState: VersionedOrderState = await orderState.getOrderState(6);
    await expect(
      orderState.transitionState(6, expiredState.version, OrderStatus.Filled, '10'),
    ).rejects.toThrow(ConflictException);
  });
});
