/**
 * Notification deduplication with delivery receipts (issue #539).
 *
 * Complements the decision-level dedupe in {@link NotificationsService} (#410)
 * at the *delivery* layer: one (user, event, channel) produces at most one
 * successful delivery, and every attempt leaves a receipt.
 *
 * - `begin()` claims the dedupe key. A duplicate while pending or delivered is
 *   suppressed (returns `duplicate: true`) so producer retries never send twice.
 * - A failed delivery may be retried up to `maxAttempts`; then it is
 *   `dead_lettered` and further attempts are refused.
 * - `confirm()` with the provider's receipt id is idempotent; a second confirm
 *   with a *different* receipt id is rejected as a conflict.
 * - Pending claims older than `pendingTimeoutMs` are treated as failed (the
 *   worker crashed) so the event is not stuck forever.
 * - Only the recipient or an admin may read receipts.
 */

export type DeliveryChannel = 'in_app' | 'email' | 'webhook';
export type DeliveryStatus = 'pending' | 'delivered' | 'failed' | 'dead_lettered';

export interface DeliveryAttempt {
  attempt: number;
  startedAt: string;
  finishedAt?: string;
  outcome?: 'delivered' | 'failed';
  error?: string;
}

export interface DeliveryReceiptActor {
  id: string;
  isAdmin?: boolean;
}

export interface DeliveryRequeueEntry {
  requeuedAt: string;
  actorId: string;
  reason: string;
}

export interface DeliveryReceipt {
  key: string;
  userId: string;
  eventId: string;
  channel: DeliveryChannel;
  status: DeliveryStatus;
  providerReceiptId?: string;
  deliveredAt?: string;
  nextRetryAt?: string;
  attempts: DeliveryAttempt[];
  requeueHistory?: DeliveryRequeueEntry[];
}

export interface DeliveryReceiptSummary {
  total: number;
  pending: number;
  delivered: number;
  failed: number;
  deadLettered: number;
  totalAttempts: number;
}

export interface BeginResult {
  duplicate: boolean;
  receipt: DeliveryReceipt;
}

export class DeliveryReceiptError extends Error {
  constructor(
    public readonly code:
      | 'not_found'
      | 'conflict'
      | 'dead_lettered'
      | 'forbidden'
      | 'invalid'
      | 'backoff',
    message: string,
  ) {
    super(message);
    this.name = 'DeliveryReceiptError';
  }
}

export interface DeliveryLedgerOptions {
  maxAttempts?: number;
  pendingTimeoutMs?: number;
  /** Maximum receipts retained in memory before evicting oldest terminal receipts (default: 50_000). */
  maxReceipts?: number;
  /** Optional base exponential backoff delay between failed retries in ms (default: 0). */
  baseRetryDelayMs?: number;
  /** Cap for exponential backoff delay in ms (default: 60_000). */
  maxRetryDelayMs?: number;
}

export const deliveryKey = (userId: string, eventId: string, channel: DeliveryChannel): string =>
  `${userId}\u0000${eventId}\u0000${channel}`;

export const VALID_DELIVERY_CHANNELS: readonly DeliveryChannel[] = ['in_app', 'email', 'webhook'];

const DEFAULT_MAX_RECEIPTS = 50_000;
const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

export class DeliveryReceiptLedger {
  private readonly receipts = new Map<string, DeliveryReceipt>();
  /** O(1) secondary index: userId -> set of delivery keys for O(K_u) per-user reads. */
  private readonly byUser = new Map<string, Set<string>>();
  /** O(1) secondary index: providerReceiptId -> delivery key for duplicate/conflict lookups. */
  private readonly byProviderReceiptId = new Map<string, string>();
  private readonly maxAttempts: number;
  private readonly pendingTimeoutMs: number;
  private readonly maxReceipts: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;

  constructor(opts: DeliveryLedgerOptions = {}) {
    this.maxAttempts = opts.maxAttempts ?? 3;
    this.pendingTimeoutMs = opts.pendingTimeoutMs ?? 5 * 60 * 1000;
    this.maxReceipts = opts.maxReceipts ?? DEFAULT_MAX_RECEIPTS;
    this.baseRetryDelayMs = opts.baseRetryDelayMs ?? 0;
    this.maxRetryDelayMs = opts.maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
    if (!Number.isInteger(this.maxAttempts) || this.maxAttempts < 1) {
      throw new DeliveryReceiptError('invalid', 'maxAttempts must be a positive integer');
    }
    if (!Number.isInteger(this.maxReceipts) || this.maxReceipts < 1) {
      throw new DeliveryReceiptError('invalid', 'maxReceipts must be a positive integer');
    }
    if (!Number.isFinite(this.baseRetryDelayMs) || this.baseRetryDelayMs < 0) {
      throw new DeliveryReceiptError('invalid', 'baseRetryDelayMs must be non-negative');
    }
    if (!Number.isFinite(this.maxRetryDelayMs) || this.maxRetryDelayMs < this.baseRetryDelayMs) {
      throw new DeliveryReceiptError('invalid', 'maxRetryDelayMs must be >= baseRetryDelayMs');
    }
  }

  begin(userId: string, eventId: string, channel: DeliveryChannel, now: number = Date.now()): BeginResult {
    if (!userId || !eventId) throw new DeliveryReceiptError('invalid', 'userId and eventId are required');
    if (!VALID_DELIVERY_CHANNELS.includes(channel)) {
      throw new DeliveryReceiptError('invalid', `unsupported delivery channel: ${String(channel)}`);
    }
    const key = deliveryKey(userId, eventId, channel);
    const existing = this.receipts.get(key);

    if (existing) {
      let reclaimedFromTimeout = false;
      if (existing.status === 'pending') {
        const last = existing.attempts[existing.attempts.length - 1];
        if (now - Date.parse(last.startedAt) < this.pendingTimeoutMs) return { duplicate: true, receipt: existing };
        this.finish(existing, 'failed', now, 'pending timeout');
        reclaimedFromTimeout = true;
      }
      if (existing.status === 'delivered') return { duplicate: true, receipt: existing };
      if (existing.status === 'dead_lettered') {
        throw new DeliveryReceiptError('dead_lettered', `delivery ${eventId} exhausted retries`);
      }
      if (!reclaimedFromTimeout && existing.nextRetryAt && now < Date.parse(existing.nextRetryAt)) {
        throw new DeliveryReceiptError(
          'backoff',
          `delivery ${eventId} is in retry backoff until ${existing.nextRetryAt}`,
        );
      }
      existing.status = 'pending';
      existing.nextRetryAt = undefined;
      existing.attempts.push({ attempt: existing.attempts.length + 1, startedAt: new Date(now).toISOString() });
      return { duplicate: false, receipt: existing };
    }

    this.evictOldestTerminalIfNeeded();

    const receipt: DeliveryReceipt = {
      key,
      userId,
      eventId,
      channel,
      status: 'pending',
      attempts: [{ attempt: 1, startedAt: new Date(now).toISOString() }],
    };
    this.storeReceipt(receipt);
    return { duplicate: false, receipt };
  }

  confirm(key: string, providerReceiptId: string, now: number = Date.now()): DeliveryReceipt {
    const receipt = this.require(key);
    if (!providerReceiptId) throw new DeliveryReceiptError('invalid', 'providerReceiptId is required');
    if (receipt.status === 'delivered') {
      if (receipt.providerReceiptId === providerReceiptId) return receipt;
      throw new DeliveryReceiptError('conflict', `delivery ${receipt.eventId} already confirmed with another receipt`);
    }
    if (receipt.status !== 'pending') {
      throw new DeliveryReceiptError('conflict', `delivery ${receipt.eventId} is ${receipt.status}`);
    }
    const existingOwner = this.byProviderReceiptId.get(providerReceiptId);
    if (existingOwner && existingOwner !== key) {
      throw new DeliveryReceiptError(
        'conflict',
        `providerReceiptId ${providerReceiptId} is already bound to another delivery`,
      );
    }
    this.finish(receipt, 'delivered', now);
    receipt.providerReceiptId = providerReceiptId;
    receipt.deliveredAt = new Date(now).toISOString();
    receipt.nextRetryAt = undefined;
    this.byProviderReceiptId.set(providerReceiptId, key);
    return receipt;
  }

  fail(key: string, error: string, now: number = Date.now()): DeliveryReceipt {
    const receipt = this.require(key);
    if (receipt.status !== 'pending') {
      throw new DeliveryReceiptError('conflict', `delivery ${receipt.eventId} is ${receipt.status}`);
    }
    this.finish(receipt, 'failed', now, error);
    return receipt;
  }

  /**
   * Operator recovery for a dead-lettered delivery (#718).
   * Admin-only; grants one additional retry attempt without ever allowing an
   * already-delivered receipt to be re-sent.
   */
  requeueDeadLetter(
    key: string,
    actor: DeliveryReceiptActor,
    reason: string,
    now: number = Date.now(),
  ): DeliveryReceipt {
    if (!actor?.isAdmin) {
      throw new DeliveryReceiptError('forbidden', 'admin privileges required to requeue dead-lettered deliveries');
    }
    const trimmedReason = (reason ?? '').trim();
    if (!trimmedReason) {
      throw new DeliveryReceiptError('invalid', 'requeue reason is required');
    }
    const receipt = this.require(key);
    if (receipt.status !== 'dead_lettered') {
      throw new DeliveryReceiptError(
        'conflict',
        `only dead_lettered deliveries can be requeued (current status: ${receipt.status})`,
      );
    }
    receipt.status = 'failed';
    receipt.nextRetryAt = undefined;
    receipt.requeueHistory = [
      ...(receipt.requeueHistory ?? []),
      {
        requeuedAt: new Date(now).toISOString(),
        actorId: actor.id,
        reason: trimmedReason,
      },
    ];
    return this.cloneReceipt(receipt);
  }

  /** Receipts for a user in O(K_u) time; callable only by that user or an admin. */
  list(userId: string, actor: DeliveryReceiptActor): DeliveryReceipt[] {
    if (actor.id !== userId && !actor.isAdmin) {
      throw new DeliveryReceiptError('forbidden', 'cannot read another user\'s delivery receipts');
    }
    const keys = this.byUser.get(userId);
    if (!keys) return [];
    const results: DeliveryReceipt[] = [];
    for (const key of keys) {
      const receipt = this.receipts.get(key);
      if (receipt) results.push(this.cloneReceipt(receipt));
    }
    return results;
  }

  /** Read a single delivery receipt with recipient-or-admin authorization in O(1). */
  getForActor(key: string, actor: DeliveryReceiptActor): DeliveryReceipt {
    const receipt = this.require(key);
    if (actor.id !== receipt.userId && !actor.isAdmin) {
      throw new DeliveryReceiptError('forbidden', 'cannot read another user\'s delivery receipt');
    }
    return this.cloneReceipt(receipt);
  }

  /** O(1) lookup by provider receipt id with recipient-or-admin authorization. */
  findByProviderReceiptId(
    providerReceiptId: string,
    actor: DeliveryReceiptActor,
  ): DeliveryReceipt | undefined {
    const key = this.byProviderReceiptId.get(providerReceiptId);
    if (!key) return undefined;
    const receipt = this.receipts.get(key);
    if (!receipt) return undefined;
    if (actor.id !== receipt.userId && !actor.isAdmin) {
      throw new DeliveryReceiptError('forbidden', 'cannot read another user\'s delivery receipt');
    }
    return this.cloneReceipt(receipt);
  }

  /** O(K_u) per-user summary counts by delivery status. */
  summarize(userId: string, actor: DeliveryReceiptActor): DeliveryReceiptSummary {
    if (actor.id !== userId && !actor.isAdmin) {
      throw new DeliveryReceiptError('forbidden', 'cannot read another user\'s delivery summary');
    }
    const summary: DeliveryReceiptSummary = {
      total: 0,
      pending: 0,
      delivered: 0,
      failed: 0,
      deadLettered: 0,
      totalAttempts: 0,
    };
    const keys = this.byUser.get(userId);
    if (!keys) return summary;
    for (const key of keys) {
      const receipt = this.receipts.get(key);
      if (!receipt) continue;
      summary.total++;
      summary.totalAttempts += receipt.attempts.length;
      if (receipt.status === 'pending') summary.pending++;
      else if (receipt.status === 'delivered') summary.delivered++;
      else if (receipt.status === 'failed') summary.failed++;
      else if (receipt.status === 'dead_lettered') summary.deadLettered++;
    }
    return summary;
  }

  /** Restore a persisted receipt (e.g. from PostgreSQL on startup). */
  hydrate(receipt: DeliveryReceipt): void {
    if (!receipt?.key || !receipt.userId || !receipt.eventId) return;
    if (!this.receipts.has(receipt.key)) {
      this.evictOldestTerminalIfNeeded();
    }
    this.storeReceipt(this.cloneReceipt(receipt));
  }

  get size(): number {
    return this.receipts.size;
  }

  get(key: string): DeliveryReceipt | undefined {
    return this.receipts.get(key);
  }

  private require(key: string): DeliveryReceipt {
    const receipt = this.receipts.get(key);
    if (!receipt) throw new DeliveryReceiptError('not_found', 'unknown delivery');
    return receipt;
  }

  private storeReceipt(receipt: DeliveryReceipt): void {
    this.receipts.set(receipt.key, receipt);
    let userKeys = this.byUser.get(receipt.userId);
    if (!userKeys) {
      userKeys = new Set<string>();
      this.byUser.set(receipt.userId, userKeys);
    }
    userKeys.add(receipt.key);
    if (receipt.providerReceiptId) {
      this.byProviderReceiptId.set(receipt.providerReceiptId, receipt.key);
    }
  }

  private evictOldestTerminalIfNeeded(): void {
    if (this.receipts.size < this.maxReceipts) return;
    for (const [key, receipt] of this.receipts) {
      if (receipt.status === 'delivered' || receipt.status === 'dead_lettered') {
        this.receipts.delete(key);
        const userKeys = this.byUser.get(receipt.userId);
        if (userKeys) {
          userKeys.delete(key);
          if (userKeys.size === 0) this.byUser.delete(receipt.userId);
        }
        if (receipt.providerReceiptId) {
          this.byProviderReceiptId.delete(receipt.providerReceiptId);
        }
        return;
      }
    }
  }

  private cloneReceipt(receipt: DeliveryReceipt): DeliveryReceipt {
    return {
      ...receipt,
      attempts: receipt.attempts.map((attempt) => ({ ...attempt })),
      requeueHistory: receipt.requeueHistory?.map((entry) => ({ ...entry })),
    };
  }

  private finish(receipt: DeliveryReceipt, outcome: 'delivered' | 'failed', now: number, error?: string): void {
    const attempt = receipt.attempts[receipt.attempts.length - 1];
    attempt.finishedAt = new Date(now).toISOString();
    attempt.outcome = outcome;
    if (error) attempt.error = error;
    if (outcome === 'delivered') {
      receipt.status = 'delivered';
      receipt.nextRetryAt = undefined;
    } else {
      const effectiveMaxAttempts = this.maxAttempts + (receipt.requeueHistory?.length ?? 0);
      if (receipt.attempts.length >= effectiveMaxAttempts) {
        receipt.status = 'dead_lettered';
        receipt.nextRetryAt = undefined;
      } else {
        receipt.status = 'failed';
        if (this.baseRetryDelayMs > 0) {
          const delayMs = Math.min(
            this.baseRetryDelayMs * 2 ** (receipt.attempts.length - 1),
            this.maxRetryDelayMs,
          );
          receipt.nextRetryAt = new Date(now + delayMs).toISOString();
        }
      }
    }
  }
}
