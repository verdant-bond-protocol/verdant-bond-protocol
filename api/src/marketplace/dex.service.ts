import {
  Injectable,
  BadRequestException,
  ConflictException,
  NotFoundException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  forwardRef,
  Optional,
} from '@nestjs/common';
import { ContractService } from '../stellar/contract.service';
import { ContractException } from '../stellar/contract-errors';
import { StellarService } from '../stellar/stellar.service';
import { NonceService } from '../common/services/nonce.service';
import { RedisService } from '../common/services/redis.service';
import { SigningKeyProvider } from '../common/services/signing-key.provider';
import { ListBondDto } from './dto/list-bond.dto';
import { BuyBondDto } from './dto/buy-bond.dto';
import { DepositQuoteDto } from './dto/deposit-quote.dto';
import { WithdrawQuoteDto } from './dto/withdraw-quote.dto';
import {
  OrderResponse,
  OrderStatus,
  QuoteAsset,
  QuoteBalanceResponse,
  QuoteTransactionResponse,
} from './interfaces/marketplace.interface';
import { nativeToScVal, scValToNative, Address } from '@stellar/stellar-sdk';
import { PaginatedResponse } from '../common/dto/pagination.dto';
import { toBigIntString } from '../common/utils';
import { ConfigService } from '../config/config.service';
import { FeatureFlagsService, FeatureFlag } from '../config/feature-flags.service';
import { normalizeQuoteAssetSymbol } from './quote-assets';
import { HolderIndexService } from '../bonds/holder-index.service';
import { PriceImpactService } from './price-impact.service';
import { OrderStateService, VersionedOrderState } from './order-state.service';

const DEX_ERROR_CODE = {
  NotInitialized: 1,
  Unauthorized: 2,
  InvalidNonce: 3,
  OrderNotFound: 4,
  OrderAlreadyFilled: 5,
  InsufficientBalance: 6,
  SelfBuyNotAllowed: 7,
  OrderExpired: 8,
  ZeroAmount: 9,
  InsufficientFunds: 10,
  Overflow: 11,
} as const;

@Injectable()
export class DexService {
  constructor(
    private readonly contractService: ContractService,
    private readonly stellarService: StellarService,
    private readonly nonceService: NonceService,
    private readonly redis: RedisService,
    private readonly signingKeys: SigningKeyProvider,
    private readonly configService: ConfigService,
    private readonly holderIndexService: HolderIndexService,
    private readonly featureFlagsService: FeatureFlagsService,
    @Optional() @Inject(forwardRef(() => PriceImpactService)) private readonly priceImpactService?: PriceImpactService,
    @Optional() private readonly orderStateService?: OrderStateService,
  ) {}

  async listOrders(
    bondId?: number,
    status?: string,
    page = 1,
    limit = 20,
    cursor?: string | number,
  ): Promise<PaginatedResponse<OrderResponse>> {
    const cursorValue = typeof cursor === 'string' ? parseInt(cursor, 10) : cursor;
    const cacheKey = cursorValue !== undefined
      ? `orders:${bondId || 'all'}:${status || 'all'}:c:${cursorValue}:${limit}`
      : `orders:${bondId || 'all'}:${status || 'all'}:${page}:${limit}`;
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached) as PaginatedResponse<OrderResponse>;
      const refreshedData = parsed.data
        .map((order) => this.refreshCachedOrderStatus(order))
        .filter((order) => !status || order.status === status);
      return { ...parsed, data: refreshedData };
    }

    const total = await this.getOrderCount();
    const matchingOrders: OrderResponse[] = [];
    
    if (cursorValue !== undefined) {
      let currentId = cursorValue + 1;
      while (matchingOrders.length < limit && currentId <= total) {
        const order = await this.tryGetOrder(currentId);
        if (order && (!bondId || order.bondId === bondId) && (!status || order.status === status)) {
          matchingOrders.push(order);
        }
        currentId++;
      }
      const nextCursor = currentId <= total ? currentId - 1 : undefined;
      const result = {
        data: matchingOrders,
        meta: { limit, total: matchingOrders.length, nextCursor, totalPages: Math.ceil(matchingOrders.length / limit) || 1 }, // total here is tricky, maybe omit it or just provide what we found? Actually better to provide total count matching filter if we can, but since we can't efficiently, we might just provide matchingOrders.length + (nextCursor ? 1 : 0) ? No, let's just put `total` as the contract `total` or we can't do full count. Wait, the previous implementation fetched ALL orders to count them and paginate.
      };
      await this.redis.cacheSet(cacheKey, 30, JSON.stringify(result), ['orders']);
      return result as any;
    }

    // Fallback for page-based offset, maintaining O(N) full fetch to know the exact total for offset stability,
    // but without the skip/duplicate bug since we fetch all and filter.
    const ids = Array.from({ length: total }, (_unused, idx) => idx + 1);
    const allMatching = (await Promise.all(ids.map((id) => this.tryGetOrder(id))))
      .filter((order): order is OrderResponse => Boolean(order))
      .filter((order) => !bondId || order.bondId === bondId)
      .filter((order) => !status || order.status === status);
    const start = (page - 1) * limit;
    const paged = allMatching.slice(start, start + limit);

    const result = {
      data: paged,
      meta: {
        page,
        limit,
        total: allMatching.length,
        totalPages: Math.ceil(allMatching.length / limit) || 1,
      },
    };

    await this.redis.cacheSet(cacheKey, 30, JSON.stringify(result), ['orders']);
    return result;
  }

  async listBondTokens(dto: ListBondDto, sellerAddress: string): Promise<OrderResponse> {
    if (!this.featureFlagsService.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)) {
      throw new HttpException('Secondary market trading is currently disabled', HttpStatus.SERVICE_UNAVAILABLE);
    }
    if (dto.expiresAfterSeconds !== undefined && dto.expiresAfterSeconds <= 0) {
      throw new BadRequestException('expiresAfterSeconds must be a positive duration');
    }
    const adminSecret = this.getAdminSecret();

    const { result, transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getDexRouterAddress(), 'list_bond_tokens', adminSecret,
      [
        Address.fromString(sellerAddress).toScVal(),
        nativeToScVal(BigInt(dto.bondId), { type: 'u64' }),
        nativeToScVal(BigInt(dto.amount), { type: 'i128' }),
        nativeToScVal(BigInt(dto.pricePerToken), { type: 'i128' }),
        nativeToScVal(dto.quoteAsset, { type: 'symbol' }),
        nativeToScVal(BigInt(dto.expiresAfterSeconds || 604800), { type: 'u64' }),
      ],
      sellerAddress,
    );

    const orderId = Number(scValToNative(result));
    await this.redis.invalidateTag('orders');
    await this.redis.invalidateTag('prices');
    await this.redis.delPattern(`orders:*`);
    await this.redis.del(`order:${orderId}`);
    await this.redis.del(`portfolio:${sellerAddress}`).catch(() => undefined);
    const createdOrder = await this.getOrder(orderId);
    if (this.orderStateService) {
      await this.orderStateService.syncOrderSnapshot(orderId, {
        expiresAt: Date.parse(createdOrder.expiresAt),
        seller: createdOrder.seller,
        pricePerToken: createdOrder.pricePerToken,
        status: createdOrder.status,
      });
    }
    return { ...createdOrder, transactionHash };
  }

  /**
   * Reconciliation (#91): the order is re-fetched directly from the ledger
   * (bypassing the read cache in `getOrder`) immediately before computing
   * proceeds, so a buy is evaluated against the order's true current state
   * rather than a copy that may be up to 60s stale. `assertOrderIsActionable`
   * then rejects a no-longer-open order with a clear, typed error before any
   * contract call is attempted.
   */
  async buyBondTokens(dto: BuyBondDto, buyerAddress: string): Promise<OrderResponse> {
    if (!this.featureFlagsService.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)) {
      throw new HttpException('Secondary market trading is currently disabled', HttpStatus.SERVICE_UNAVAILABLE);
    }
    const order = await this.fetchOrderFromLedger(dto.orderId);
    this.assertOrderIsActionable(order);
    if (dto.expectedExpiresAt !== undefined && dto.expectedExpiresAt !== order.expiresAt) {
      throw new ConflictException(
        `Stale order state: expiry changed from ${dto.expectedExpiresAt} to ${order.expiresAt}. Refresh and retry.`,
      );
    }
    if (
      dto.expectedPricePerToken !== undefined &&
      String(dto.expectedPricePerToken) !== order.pricePerToken
    ) {
      throw new ConflictException(
        `Stale order state: price changed from ${dto.expectedPricePerToken} to ${order.pricePerToken}. Refresh and retry.`,
      );
    }
    if (BigInt(dto.amount) > BigInt(order.amount)) {
      throw new ConflictException(
        `Stale quote: requested ${dto.amount} tokens but only ${order.amount} remain. Refresh and review the updated quote.`,
      );
    }
    if (BigInt(dto.maxPrice) < BigInt(order.pricePerToken)) {
      throw new ConflictException(
        `Stale price: current price ${order.pricePerToken} exceeds your maximum ${dto.maxPrice}. Refresh and approve a new maximum.`,
      );
    }
    let stateBeforeSettlement: VersionedOrderState | undefined;
    if (this.orderStateService) {
      await this.orderStateService.syncOrderSnapshot(dto.orderId, {
        expiresAt: Date.parse(order.expiresAt),
        seller: order.seller,
        pricePerToken: order.pricePerToken,
      });
      stateBeforeSettlement = await this.orderStateService.validateFreshState(dto.orderId, {
        expectedVersion: dto.expectedVersion,
        expectedPricePerToken: dto.expectedPricePerToken,
      });
    } else if (dto.expectedVersion !== undefined && dto.expectedVersion !== 0) {
      throw new ConflictException(
        `Stale order state for order ${dto.orderId}: expected version ${dto.expectedVersion} cannot be verified without state tracking.`,
      );
    }
    const proceeds = BigInt(order.pricePerToken) * BigInt(dto.amount);

    const escrowed = await this.getQuoteBalance(buyerAddress, order.quoteAsset);
    if (BigInt(escrowed.balance) < proceeds) {
      throw new BadRequestException(
        `Insufficient escrowed ${order.quoteAsset}: required ${proceeds}, escrowed ${escrowed.balance}. ` +
        'Call POST /marketplace/escrow/deposit before purchasing.',
      );
    }

    if (this.priceImpactService) {
      // #638: evaluate the fill the buyer will actually get — this order, at
      // this order's price — against the buyer's own tolerance as well as the
      // tier cap. Runs before any contract call, so a rejection consumes no
      // nonce and moves no escrow.
      const evaluation = await this.priceImpactService.evaluatePriceImpact(
        order.bondId,
        dto.amount.toString(),
        order.quoteAsset,
        { targetOrder: order, maxPriceImpactBps: dto.maxPriceImpactBps },
      );
      this.priceImpactService.assertPriceImpactPermitted(evaluation);
    }

    const adminSecret = this.getAdminSecret();

    let pendingTransition: VersionedOrderState | undefined;
    if (this.orderStateService && stateBeforeSettlement) {
      const remainingAfter = BigInt(order.amount) - BigInt(dto.amount);
      const nextStatus = remainingAfter === 0n ? OrderStatus.Filled : OrderStatus.PartiallyFilled;
      pendingTransition = await this.orderStateService.transitionState(
        dto.orderId,
        stateBeforeSettlement.version,
        nextStatus,
        String(dto.amount),
      );
    }

    let transactionHash: string | undefined;
    try {
      ({ transactionHash } = await this.contractService.invokeContractMethod(
        this.configService.getDexRouterAddress(), 'execute_purchase', adminSecret,
        [
          Address.fromString(buyerAddress).toScVal(),
          nativeToScVal(BigInt(dto.orderId), { type: 'u64' }),
          nativeToScVal(BigInt(dto.maxPrice), { type: 'i128' }),
          nativeToScVal(BigInt(dto.amount), { type: 'i128' }),
        ],
        buyerAddress,
      ));
    } catch (error) {
      const mapped = this.mapDexError(error);
      if (this.orderStateService && pendingTransition) {
        if (mapped instanceof ConflictException) {
          await this.reconcileFailedOrderState(dto.orderId).catch(() => undefined);
        } else {
          await this.orderStateService.rollbackAfterSettlementFailure(dto.orderId).catch(() => undefined);
        }
      }
      throw mapped;
    }

    await this.holderIndexService.recordTransfer(order.bondId, order.seller, buyerAddress);

    await this.redis.invalidateTag('orders');
    await this.redis.invalidateTag('prices');
    await this.redis.delPattern(`orders:*`);
    await this.redis.del(`order:${dto.orderId}`);
    await this.redis.del(`portfolio:${buyerAddress}`).catch(() => undefined);
    return { ...(await this.getOrder(dto.orderId)), transactionHash };
  }

  /**
   * Reconciliation (#91): same fresh-fetch-then-assert guard as
   * `buyBondTokens`, applied before `cancel_listing`. The contract invocation
   * is now also wrapped in `mapDexError` (previously unmapped), so a
   * contract-level rejection in the narrow race window between this check
   * and the on-chain call (e.g. the order was just filled) still surfaces as
   * a clean, typed error instead of a raw, unmapped exception.
   */
  async cancelOrder(orderId: number, callerAddress: string): Promise<void> {
    if (!callerAddress) {
      throw new BadRequestException('Caller wallet address is required to cancel an order');
    }
    const order = await this.fetchOrderFromLedger(orderId);
    this.assertCancelAuthorized(order, callerAddress);
    this.assertOrderIsActionable(order);

    const adminSecret = this.getAdminSecret();

    try {
      await this.contractService.invokeContractMethod(
        this.configService.getDexRouterAddress(), 'cancel_listing', adminSecret,
        [
          Address.fromString(callerAddress).toScVal(),
          nativeToScVal(BigInt(orderId), { type: 'u64' }),
        ],
        callerAddress,
      );
    } catch (error) {
      throw this.mapDexError(error);
    }

    if (this.orderStateService) {
      await this.orderStateService.clearOnCancellation(orderId);
    }
    await this.redis.invalidateTag('orders');
    await this.redis.invalidateTag('prices');
    await this.redis.delPattern(`orders:*`);
    await this.redis.del(`order:${orderId}`);
    await this.redis.del(`portfolio:${callerAddress}`).catch(() => undefined);
  }

  /**
   * Explicitly expires an order whose `expiresAt` timestamp has elapsed (#609).
   * Authorized for the order seller or the protocol admin. Idempotent on retry.
   */
  async expireOrder(orderId: number, callerAddress: string): Promise<OrderResponse> {
    if (!callerAddress) {
      throw new BadRequestException('Caller wallet address is required to expire an order');
    }
    const order = await this.fetchOrderFromLedger(orderId);
    this.assertCancelAuthorized(order, callerAddress);

    if (order.status === OrderStatus.Filled || order.status === OrderStatus.Cancelled) {
      throw new ConflictException(
        `Order ${orderId} is already ${order.status} and cannot be expired.`,
      );
    }

    const expiresAtMs = Date.parse(order.expiresAt);
    if (order.status !== OrderStatus.Expired && Date.now() < expiresAtMs) {
      throw new BadRequestException(
        `Order ${orderId} has not expired yet (expiresAt: ${order.expiresAt}).`,
      );
    }

    if (this.orderStateService) {
      await this.orderStateService.syncOrderSnapshot(orderId, {
        expiresAt: expiresAtMs,
        seller: order.seller,
        pricePerToken: order.pricePerToken,
      });
      await this.orderStateService.expireOrder(orderId, callerAddress);
    }

    await this.redis.invalidateTag('orders');
    await this.redis.invalidateTag('prices');
    await this.redis.delPattern(`orders:*`);
    await this.redis.del(`order:${orderId}`);

    return { ...order, status: OrderStatus.Expired };
  }

  async getOrderState(orderId: number): Promise<VersionedOrderState> {
    const order = await this.fetchOrderFromLedger(orderId);
    if (!this.orderStateService) {
      return {
        orderId,
        version: 0,
        status: order.status,
        filledAmount: '0',
        lastModified: Date.now(),
        expiresAt: Date.parse(order.expiresAt),
        seller: order.seller,
        pricePerToken: order.pricePerToken,
      };
    }
    const synced = await this.orderStateService.syncOrderSnapshot(orderId, {
      expiresAt: Date.parse(order.expiresAt),
      seller: order.seller,
      pricePerToken: order.pricePerToken,
      status: order.status === OrderStatus.Expired ? OrderStatus.Expired : undefined,
    });
    return {
      ...synced,
      status: this.orderStateService.effectiveStatus(synced),
    };
  }

  async getOrder(orderId: number): Promise<OrderResponse> {
    const cacheKey = `order:${orderId}`;
    const cached = await this.redis.get(cacheKey);
    if (cached) {
      return this.refreshCachedOrderStatus(JSON.parse(cached) as OrderResponse);
    }

    const order = await this.fetchOrderFromLedger(orderId);

    await this.redis.setEx(cacheKey, 60, JSON.stringify(order));
    return order;
  }

  /** Reads the order directly from the ledger, bypassing the Redis cache entirely. */
  async fetchOrderFromLedger(orderId: number): Promise<OrderResponse> {
    const orderScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getDexRouterAddress(),
      method: 'get_order',
      args: [nativeToScVal(BigInt(orderId), { type: 'u64' })],
    });
    return this.decodeOrder(scValToNative(orderScVal) as any[]);
  }

  /**
   * Rejects an order that is not currently open for buy/cancel, with a clear
   * message identifying its actual state (#91).
   */
  private assertOrderIsActionable(order: OrderResponse): void {
    if (order.status === OrderStatus.Expired) {
      throw new ConflictException(
        `Order ${order.id} expired at ${order.expiresAt} and is no longer actionable.`,
      );
    }
    if (order.status !== OrderStatus.Open && order.status !== OrderStatus.PartiallyFilled) {
      throw new ConflictException(
        `Order ${order.id} is no longer available (status: ${order.status}). Refresh to see the latest order list.`,
      );
    }
  }

  private assertCancelAuthorized(order: OrderResponse, callerAddress: string): void {
    if (callerAddress === order.seller) {
      return;
    }
    const adminAddress = this.getAdminAddressSafe();
    if (adminAddress && callerAddress === adminAddress) {
      return;
    }
    throw new ForbiddenException(
      `Wallet ${callerAddress} is not authorized to mutate order ${order.id}`,
    );
  }

  private getAdminAddressSafe(): string | null {
    try {
      const secret = this.getAdminSecret();
      return this.stellarService.getKeypairFromSecret(secret).publicKey();
    } catch {
      return process.env.STELLAR_PUBLIC_KEY ?? null;
    }
  }

  private refreshCachedOrderStatus(order: OrderResponse): OrderResponse {
    if (!order.expiresAt) {
      return order;
    }
    const expiresAtSeconds = Math.floor(Date.parse(order.expiresAt) / 1000);
    if (!Number.isFinite(expiresAtSeconds)) {
      return order;
    }
    const effective = this.deriveEffectiveStatus(order.status, expiresAtSeconds);
    return effective === order.status ? order : { ...order, status: effective };
  }

  private async reconcileFailedOrderState(orderId: number): Promise<void> {
    if (!this.orderStateService) return;
    const latest = await this.fetchOrderFromLedger(orderId);
    if (latest.status === OrderStatus.Expired) {
      await this.orderStateService.syncOrderSnapshot(orderId, {
        expiresAt: Date.parse(latest.expiresAt),
      });
      await this.orderStateService.expireOrder(orderId, 'system:dex-reconcile');
    } else if (latest.status === OrderStatus.Filled) {
      await this.orderStateService.markSettled(orderId);
    }
  }

  async getQuoteBalance(
    address: string,
    asset: QuoteAsset = 'USDC',
  ): Promise<QuoteBalanceResponse> {
    // Callers that reach here without going through a DTO's @IsQuoteAssetSymbol
    // (e.g. the default above, or an internal caller) still get the same
    // registry check + canonical casing before we build the contract call.
    const normalizedAsset = normalizeQuoteAssetSymbol(asset);

    const balanceScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getDexRouterAddress(),
      method: 'get_quote_balance',
      args: [
        Address.fromString(address).toScVal(),
        nativeToScVal(normalizedAsset, { type: 'symbol' }),
      ],
    });
    const balance = toBigIntString(scValToNative(balanceScVal));
    return { address, asset: normalizedAsset, balance };
  }

  async depositQuote(
    dto: DepositQuoteDto,
    callerAddress: string,
  ): Promise<QuoteTransactionResponse> {
    const adminSecret = this.getAdminSecret();

    const { transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getDexRouterAddress(), 'deposit_quote', adminSecret,
      [
        Address.fromString(callerAddress).toScVal(),
        nativeToScVal(dto.asset, { type: 'symbol' }),
        nativeToScVal(BigInt(dto.amount), { type: 'i128' }),
      ],
      callerAddress,
    );

    await this.redis.del(`portfolio:${callerAddress}`).catch(() => undefined);
    await this.invalidateQuoteBalanceIndex(callerAddress, dto.asset);

    return { address: callerAddress, asset: dto.asset, amount: dto.amount, transactionHash };
  }

  async withdrawQuote(
    dto: WithdrawQuoteDto,
    callerAddress: string,
  ): Promise<QuoteTransactionResponse> {
    const adminSecret = this.getAdminSecret();

    const { transactionHash } = await this.contractService.invokeContractMethod(
      this.configService.getDexRouterAddress(), 'withdraw_quote', adminSecret,
      [
        Address.fromString(callerAddress).toScVal(),
        nativeToScVal(dto.asset, { type: 'symbol' }),
        nativeToScVal(BigInt(dto.amount), { type: 'i128' }),
      ],
      callerAddress,
    );

    await this.redis.del(`portfolio:${callerAddress}`).catch(() => undefined);
    await this.invalidateQuoteBalanceIndex(callerAddress, dto.asset);

    return { address: callerAddress, asset: dto.asset, amount: dto.amount, transactionHash };
  }

  private quoteBalanceIndexKey(address: string, asset: QuoteAsset): string {
    return `quote:balance:${address}:${asset}`;
  }

  /**
   * Reconciliation (#recon): the API/indexed view of a wallet's escrowed quote
   * balance. The reconciliation job compares this against the on-chain
   * `get_quote_balance` value. Deposit/withdraw keep it fresh by evicting it;
   * a missed eviction is exactly what reconciliation surfaces as a balance
   * mismatch (a "stale cache" divergence).
   */
  async getIndexedQuoteBalance(address: string, asset: QuoteAsset): Promise<string | null> {
    return this.redis.get(this.quoteBalanceIndexKey(address, asset));
  }

  async setIndexedQuoteBalance(address: string, asset: QuoteAsset, balance: string): Promise<void> {
    await this.redis.setEx(this.quoteBalanceIndexKey(address, asset), 86_400, balance);
  }

  private async invalidateQuoteBalanceIndex(address: string, assetSymbol: string): Promise<void> {
    const asset = normalizeQuoteAssetSymbol(assetSymbol);
    await this.redis.del(this.quoteBalanceIndexKey(address, asset));
  }

  private decodeOrder(data: any[]): OrderResponse {
    const rawStatus = this.orderStatusFromIndex(Number(data[6]));
    const expiresAtSeconds = Number(data[8]);
    return {
      id: Number(data[0]),
      seller: data[1] as string,
      bondId: Number(data[2]),
      amount: toBigIntString(data[3]),
      pricePerToken: toBigIntString(data[4]),
      quoteAsset: data[5] as QuoteAsset,
      status: this.deriveEffectiveStatus(rawStatus, expiresAtSeconds),
      createdAt: new Date(Number(data[7]) * 1000).toISOString(),
      expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
    };
  }

  private orderStatusFromIndex(index: number): OrderStatus {
    return (
      [
        OrderStatus.Open,
        OrderStatus.PartiallyFilled,
        OrderStatus.Filled,
        OrderStatus.Cancelled,
        OrderStatus.Expired,
      ][index] ?? OrderStatus.Open
    );
  }

  /**
   * Reconciliation (#91): the contract's own persisted `status` only becomes
   * `Expired` once the batched `clean_expired_orders` admin sweep (hourly,
   * see `dex.scheduler.ts`) has visited that order id -- it does not update
   * lazily on read. `expires_at` (a ledger-timestamp, i.e. Unix epoch
   * seconds -- see Stellar's Soroban `Env::ledger().timestamp()` docs) is
   * always current on every read, so deriving the effective status from it
   * here means every API response reflects true expiry immediately, instead
   * of for up to an hour after the deadline passes. Mirrors the contract's
   * own `is_order_expired` check (`ledger_timestamp >= expires_at`) against
   * server wall-clock time. O(1).
   */
  private deriveEffectiveStatus(rawStatus: OrderStatus, expiresAtSeconds: number): OrderStatus {
    const isOpenState = rawStatus === OrderStatus.Open || rawStatus === OrderStatus.PartiallyFilled;
    const nowSeconds = Math.floor(Date.now() / 1000);
    return isOpenState && nowSeconds >= expiresAtSeconds ? OrderStatus.Expired : rawStatus;
  }

  private getAdminSecret(): string {
    return this.signingKeys.adminSecret();
  }

  /**
   * Invoke one bounded `clean_expired_orders` pass.
   * Pass `startId` from the previous result's `nextStartId` (or `1` / `0` to begin).
   * When `nextStartId` is `0`, the scan has reached `order_count`.
   */
  async cleanExpiredOrders(
    startId = 1,
    limit = 50,
  ): Promise<{ cleaned: number; nextStartId: number }> {
    const adminSecret = this.getAdminSecret();
    const adminAddress = this.stellarService
      .getKeypairFromSecret(adminSecret)
      .publicKey();

    const { result } = await this.contractService.invokeContractMethod(
      this.configService.getDexRouterAddress(),
      'clean_expired_orders',
      adminSecret,
      [
        Address.fromString(adminAddress).toScVal(),
        nativeToScVal(BigInt(startId), { type: 'u64' }),
        nativeToScVal(limit, { type: 'u32' }),
      ],
      adminAddress,
    );

    const decoded = scValToNative(result) as { cleaned?: number; next_start_id?: number } | unknown[];
    if (Array.isArray(decoded)) {
      return {
        cleaned: Number(decoded[0]),
        nextStartId: Number(decoded[1]),
      };
    }
    return {
      cleaned: Number((decoded as any).cleaned ?? 0),
      nextStartId: Number((decoded as any).next_start_id ?? 0),
    };
  }

  async getOrderCount(): Promise<number> {
    const countScVal = await this.contractService.simulateCall({
      contractAddress: this.configService.getDexRouterAddress(),
      method: 'order_count',
      args: [],
    });
    return Number(scValToNative(countScVal));
  }

  private async tryGetOrder(id: number): Promise<OrderResponse | null> {
    try {
      const orderScVal = await this.contractService.simulateCall({
        contractAddress: this.configService.getDexRouterAddress(),
        method: 'get_order',
        args: [nativeToScVal(BigInt(id), { type: 'u64' })],
      });
      return this.decodeOrder(scValToNative(orderScVal) as any[]);
    } catch {
      return null;
    }
  }

  private mapDexError(error: unknown): Error {
    let code: number | undefined;
    if (error instanceof ContractException) {
      code = error.rawErrorCode as number | undefined;
    } else {
      const message = error instanceof Error ? error.message : String(error);
      const match = message.match(/#(\d+)/) ?? message.match(/Error\(-(\d+)/);
      code = match ? Number(match[1]) : undefined;
    }

    if (code === DEX_ERROR_CODE.InsufficientFunds) {
      return new HttpException(
        'Insufficient escrowed funds. Call POST /marketplace/escrow/deposit before purchasing.',
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    // Reconciliation (#91): the pre-flight fetch in buyBondTokens/cancelOrder
    // narrows this to a rare race (the order changed state in the moment
    // between that check and this on-chain call), but it can still happen --
    // map it to the same clear, typed conflict rather than a raw contract error.
    if (code === DEX_ERROR_CODE.OrderAlreadyFilled || code === DEX_ERROR_CODE.OrderExpired) {
      return new ConflictException(
        'Order state changed on-chain before this action completed. Refresh to see the latest order list.',
      );
    }

    if (code === DEX_ERROR_CODE.OrderNotFound) {
      return new NotFoundException('Order not found.');
    }

    // A ContractException is itself an HttpException: returning it unchanged
    // keeps its stable code and retry classification for consumers (#641).
    if (error instanceof HttpException) {
      return error;
    }

    return new BadRequestException(error instanceof Error ? error.message : String(error));
  }
}
