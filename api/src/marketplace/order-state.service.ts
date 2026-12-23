import {
  Injectable,
  BadRequestException,
  ConflictException,
  Optional,
} from '@nestjs/common';
import { RedisService } from '../common/services/redis.service';
import { OrderStatus } from './interfaces/marketplace.interface';
import { EventLedgerService } from '../ledger/event-ledger.service';

/**
 * Versioned order state machine (#200, #609) for serialized transitions that
 * prevent concurrent cancel-vs-match races, enforce order expiry, and reject
 * stale-state submissions using optimistic concurrency control.
 */

export interface VersionedOrderState {
  orderId: number;
  version: number;
  status: OrderStatus;
  filledAmount: string;
  lastModified: number;
  expiresAt?: number | null;
  seller?: string;
  pricePerToken?: string;
  expiredAt?: number | null;
}

export interface StaleStateExpectation {
  expectedVersion?: number;
  expectedStatus?: OrderStatus;
  expectedPricePerToken?: string;
  nowMs?: number;
}

const TERMINAL_ORDER_STATUSES = new Set<OrderStatus>([
  OrderStatus.Filled,
  OrderStatus.Cancelled,
  OrderStatus.Expired,
]);

@Injectable()
export class OrderStateService {
  constructor(
    private readonly redis: RedisService,
    @Optional() private readonly ledger?: EventLedgerService,
  ) {}

  private keyOf(orderId: number): string {
    return `order:state:${orderId}`;
  }

  isExpired(state: Pick<VersionedOrderState, 'status' | 'expiresAt'>, nowMs = Date.now()): boolean {
    if (state.status === OrderStatus.Expired) {
      return true;
    }
    const isActionable =
      state.status === OrderStatus.Open || state.status === OrderStatus.PartiallyFilled;
    return isActionable && state.expiresAt != null && nowMs >= state.expiresAt;
  }

  effectiveStatus(
    state: Pick<VersionedOrderState, 'status' | 'expiresAt'>,
    nowMs = Date.now(),
  ): OrderStatus {
    return this.isExpired(state, nowMs) ? OrderStatus.Expired : state.status;
  }

  /**
   * Atomically reads or initializes order state. Returns the versioned state
   * and prevents lost updates through optimistic concurrency.
   */
  async getOrderState(orderId: number): Promise<VersionedOrderState> {
    const key = this.keyOf(orderId);
    const raw = await this.redis.get(key);
    if (raw) {
      return JSON.parse(raw) as VersionedOrderState;
    }

    const initial: VersionedOrderState = {
      orderId,
      version: 0,
      status: OrderStatus.Open,
      filledAmount: '0',
      lastModified: Date.now(),
    };
    await this.redis.setEx(key, 86_400 * 7, JSON.stringify(initial));
    return initial;
  }

  /**
   * Synchronizes ledger metadata (expiry, seller, price) into the versioned
   * state record without advancing the concurrency version.
   */
  async syncOrderSnapshot(
    orderId: number,
    snapshot: {
      expiresAt?: number | null;
      seller?: string;
      pricePerToken?: string;
      status?: OrderStatus;
    },
  ): Promise<VersionedOrderState> {
    const key = this.keyOf(orderId);
    const current = await this.getOrderState(orderId);
    const updated: VersionedOrderState = {
      ...current,
      expiresAt: snapshot.expiresAt !== undefined ? snapshot.expiresAt : current.expiresAt,
      seller: snapshot.seller ?? current.seller,
      pricePerToken: snapshot.pricePerToken ?? current.pricePerToken,
      status: snapshot.status ?? current.status,
      lastModified: Date.now(),
    };
    await this.redis.setEx(key, 86_400 * 7, JSON.stringify(updated));
    return updated;
  }

  /**
   * Rejects expired or stale-state requests before any settlement or
   * cancellation mutation is sent on-chain (#609).
   */
  async validateFreshState(
    orderId: number,
    expectation: StaleStateExpectation = {},
  ): Promise<VersionedOrderState> {
    const nowMs = expectation.nowMs ?? Date.now();
    const state = await this.getOrderState(orderId);

    if (expectation.expectedVersion !== undefined && state.version !== expectation.expectedVersion) {
      throw new ConflictException(
        `Stale order state for order ${orderId}: expected version ${expectation.expectedVersion}, found ${state.version}. Refresh order state and retry.`,
      );
    }

    const effective = this.effectiveStatus(state, nowMs);
    if (effective === OrderStatus.Expired) {
      throw new ConflictException(
        `Order ${orderId} has expired and can no longer be filled or cancelled.`,
      );
    }

    if (expectation.expectedStatus !== undefined && effective !== expectation.expectedStatus) {
      throw new ConflictException(
        `Stale order status for order ${orderId}: expected ${expectation.expectedStatus}, found ${effective}.`,
      );
    }

    if (
      expectation.expectedPricePerToken !== undefined &&
      state.pricePerToken !== undefined &&
      state.pricePerToken !== expectation.expectedPricePerToken
    ) {
      throw new ConflictException(
        `Stale order price for order ${orderId}: expected ${expectation.expectedPricePerToken}, found ${state.pricePerToken}.`,
      );
    }

    return state;
  }

  /**
   * Attempts a state transition with optimistic concurrency control. Throws
   * ConflictException if the version has changed (concurrent modification),
   * if the order is already in a terminal state, or if the order has expired.
   */
  async transitionState(
    orderId: number,
    currentVersion: number,
    newStatus: OrderStatus,
    filledAmount?: string,
    opts?: {
      nowMs?: number;
      allowExpiredTransition?: boolean;
      expiresAt?: number | null;
      pricePerToken?: string;
      seller?: string;
    },
  ): Promise<VersionedOrderState> {
    const key = this.keyOf(orderId);
    const existing = await this.getOrderState(orderId);
    const nowMs = opts?.nowMs ?? Date.now();

    if (existing.version !== currentVersion) {
      throw new ConflictException(
        `Order ${orderId} was modified concurrently (version conflict: expected ${currentVersion}, found ${existing.version}). Retry with fresh order state.`,
      );
    }

    if (TERMINAL_ORDER_STATUSES.has(existing.status)) {
      throw new ConflictException(
        `Order ${orderId} is already in terminal state ${existing.status} and cannot transition to ${newStatus}.`,
      );
    }

    if (
      !opts?.allowExpiredTransition &&
      newStatus !== OrderStatus.Expired &&
      this.isExpired(existing, nowMs)
    ) {
      throw new ConflictException(
        `Order ${orderId} has expired and cannot transition to ${newStatus}.`,
      );
    }

    const newState: VersionedOrderState = {
      ...existing,
      orderId,
      version: currentVersion + 1,
      status: newStatus,
      filledAmount: filledAmount ?? existing.filledAmount,
      lastModified: nowMs,
      expiresAt: opts?.expiresAt !== undefined ? opts.expiresAt : existing.expiresAt,
      pricePerToken: opts?.pricePerToken ?? existing.pricePerToken,
      seller: opts?.seller ?? existing.seller,
      expiredAt: newStatus === OrderStatus.Expired ? nowMs : existing.expiredAt,
    };

    await this.redis.setEx(key, 86_400 * 7, JSON.stringify(newState));
    return newState;
  }

  /**
   * Transitions an expired order to `OrderStatus.Expired` idempotently (#609).
   * Safe to retry: an already-expired order returns its existing state without
   * duplicating ledger events.
   */
  async expireOrder(
    orderId: number,
    actor = 'system:order-expiry',
    nowMs = Date.now(),
  ): Promise<VersionedOrderState> {
    const current = await this.getOrderState(orderId);

    if (current.status === OrderStatus.Expired) {
      return current;
    }

    if (current.status === OrderStatus.Filled || current.status === OrderStatus.Cancelled) {
      throw new ConflictException(
        `Order ${orderId} is already ${current.status} and cannot be expired.`,
      );
    }

    if (current.expiresAt != null && nowMs < current.expiresAt) {
      throw new BadRequestException(
        `Order ${orderId} has not expired yet (expiresAt=${current.expiresAt}, now=${nowMs}).`,
      );
    }

    const expired = await this.transitionState(
      orderId,
      current.version,
      OrderStatus.Expired,
      current.filledAmount,
      { nowMs, allowExpiredTransition: true },
    );

    await this.ledger?.appendSafe({
      type: 'order.expired',
      actor,
      subjectType: 'marketplace-order',
      subjectId: String(orderId),
      payload: {
        fromStatus: current.status,
        fromVersion: current.version,
        toVersion: expired.version,
        filledAmount: expired.filledAmount,
        expiresAt: current.expiresAt ?? null,
        expiredAt: nowMs,
      },
    });

    return expired;
  }

  /**
   * Rolls back order state after on-chain settlement failure. Reverts to
   * Open status and clears the filledAmount to allow retry.
   */
  async rollbackAfterSettlementFailure(orderId: number): Promise<VersionedOrderState> {
    const current = await this.getOrderState(orderId);
    const rolled = await this.transitionState(
      orderId,
      current.version,
      OrderStatus.Open,
      '0',
      { allowExpiredTransition: true },
    );
    await this.ledger?.appendSafe({
      type: 'settlement.rolled_back',
      actor: 'system:order-state',
      subjectType: 'marketplace-order',
      subjectId: String(orderId),
      payload: {
        fromStatus: current.status,
        fromVersion: current.version,
        revertedFilledAmount: current.filledAmount,
        toVersion: rolled.version,
      },
    });
    return rolled;
  }

  /**
   * Marks an order as settled. Used to track final state and prevent
   * further state transitions.
   */
  async markSettled(orderId: number, nowMs = Date.now()): Promise<VersionedOrderState> {
    const current = await this.getOrderState(orderId);
    if (this.isExpired(current, nowMs)) {
      throw new ConflictException(
        `Order ${orderId} has expired and cannot be settled.`,
      );
    }
    const settled = await this.transitionState(orderId, current.version, OrderStatus.Filled, undefined, {
      nowMs,
    });
    await this.ledger?.appendSafe({
      type: 'settlement.completed',
      actor: 'system:order-state',
      subjectType: 'marketplace-order',
      subjectId: String(orderId),
      payload: {
        fromStatus: current.status,
        filledAmount: settled.filledAmount,
        version: settled.version,
      },
    });
    return settled;
  }

  /**
   * Clears order state when an order is cancelled. Allows the seller to
   * re-list or modify the order without version conflicts.
   */
  async clearOnCancellation(orderId: number): Promise<void> {
    await this.redis.del(this.keyOf(orderId));
  }
}
