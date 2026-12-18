import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';
import {
  BeginResult,
  DeliveryChannel,
  DeliveryReceipt,
  DeliveryReceiptActor,
  DeliveryReceiptLedger,
  DeliveryReceiptSummary,
  deliveryKey,
} from './delivery-receipts';

export const OPTIONAL_NOTIFICATION_CATEGORIES = ['bond_updates', 'coupon_updates', 'project_reports'] as const;
export const MANDATORY_NOTIFICATION_CATEGORIES = ['compliance', 'security', 'settlement_failure'] as const;
export type OptionalNotificationCategory = typeof OPTIONAL_NOTIFICATION_CATEGORIES[number];
export type NotificationCategory = OptionalNotificationCategory | typeof MANDATORY_NOTIFICATION_CATEGORIES[number];

/**
 * Routing table: every known notification type maps to a category so the
 * delivery engine can decide mandatory vs optional without callers having
 * to know the category.
 */
const TYPE_CATEGORY: Record<string, NotificationCategory> = {
  BOND_ISSUED: 'bond_updates',
  COUPON_DISTRIBUTED: 'coupon_updates',
  PROJECT_REPORT: 'project_reports',
  RECOVERY_INTERRUPTED: 'settlement_failure',
  PARTIAL_FAILURE: 'settlement_failure',
  COMPLIANCE_ALERT: 'compliance',
  SECURITY_ALERT: 'security',
};

/**
 * How far back decisions are restored at startup for duplicate suppression
 * (#410). Producer retries arrive within minutes or hours; 30 days covers a
 * long outage without loading the whole decision history into memory.
 */
const DEDUPE_RESTORE_WINDOW_DAYS = 30;

const decisionKey = (userId: string, eventId: string): string => `${userId}\u0000${eventId}`;

export interface NotificationDecision {
  userId: string;
  eventId: string;
  type: string;
  category: NotificationCategory;
  delivered: boolean;
  mandatory: boolean;
  decidedAt: string;
}

export interface Notification {
  id: string;
  userId: string;
  type: string;
  message: string;
  /**
   * Per-user read state. This is a read receipt, not a visibility flag: an
   * unread notification is still listed by default, and the caller filters on
   * it explicitly rather than the flag quietly removing rows.
   */
  read: boolean;
  readAt?: string;
  link?: string;
  eventId: string; // Used for deduplication
  createdAt: Date;
  category?: NotificationCategory;
  mandatory?: boolean;
}

export interface NotificationQuery {
  /** Return only unread notifications. */
  unreadOnly?: boolean;
  /** Return only notifications for this type. */
  type?: string;
}

/**
 * One entry in the durable preference change history.
 *
 * Stored in `notification_preference_history` so operators can audit when
 * and why a user changed their optional-category opt-ins, and so that
 * mandatory-category override events are permanently visible.
 */
export interface PreferenceHistoryEntry {
  id: string;
  userId: string;
  changedAt: string;
  /** Snapshot of preferences before this change. */
  before: Record<OptionalNotificationCategory, boolean>;
  /** Snapshot of preferences after this change. */
  after: Record<OptionalNotificationCategory, boolean>;
  /** Free-text reason supplied by the caller (defaults to 'user_request'). */
  reason: string;
}

export interface ChannelDeliveryBeginResult {
  suppressedByPreference: boolean;
  duplicate: boolean;
  receipt: DeliveryReceipt | null;
}

@Injectable()
export class NotificationsService implements OnModuleInit, OnModuleDestroy {
  private notifications: Notification[] = [];
  private preferences = new Map<string, Record<OptionalNotificationCategory, boolean>>();
  private decisions: NotificationDecision[] = [];
  /**
   * Every (user, event) already decided — delivered or suppressed (#410).
   * An O(1) lookup that makes a decision final: a redelivered event never
   * produces a second decision or a second inbox entry.
   */
  private readonly decidedEvents = new Set<string>();
  /**
   * Per-(user, event, channel) delivery deduplication and receipt ledger (#718).
   */
  private readonly deliveryLedger = new DeliveryReceiptLedger();
  /** In-memory fallback for preference history when no DB is configured. */
  private preferenceHistory: PreferenceHistoryEntry[] = [];
  private readonly pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL }) : null;
  private readonly logger = new Logger(NotificationsService.name);

  async onModuleInit(): Promise<void> {
    if (!this.pool) return;
    await this.pool.query(`CREATE TABLE IF NOT EXISTS notification_preferences (
      user_id TEXT PRIMARY KEY, preferences JSONB NOT NULL
    )`);
    await this.pool.query(`CREATE TABLE IF NOT EXISTS notification_decisions (
      id BIGSERIAL PRIMARY KEY, user_id TEXT NOT NULL, event_id TEXT NOT NULL,
      type TEXT NOT NULL, category TEXT NOT NULL, delivered BOOLEAN NOT NULL,
      mandatory BOOLEAN NOT NULL, decided_at TIMESTAMPTZ NOT NULL,
      UNIQUE (user_id, event_id)
    )`);
    /**
     * Durable preference-change audit trail.  Each row captures a before/after
     * snapshot so mandatory-override events and user opt-outs are permanently
     * visible to operators.
     */
    await this.pool.query(`CREATE TABLE IF NOT EXISTS notification_preference_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL,
      before_prefs JSONB NOT NULL,
      after_prefs  JSONB NOT NULL,
      reason TEXT NOT NULL DEFAULT 'user_request'
    )`);
    await this.pool.query(`CREATE INDEX IF NOT EXISTS notification_preference_history_user_idx
      ON notification_preference_history (user_id, changed_at DESC)`);

    const rows = await this.pool.query('SELECT user_id, preferences FROM notification_preferences');
    for (const row of rows.rows) this.preferences.set(row.user_id, row.preferences);

    // Duplicate suppression survives a restart for the restore window (#410).
    const decided = await this.pool.query(
      `SELECT user_id, event_id FROM notification_decisions
        WHERE decided_at > now() - make_interval(days => $1)`,
      [DEDUPE_RESTORE_WINDOW_DAYS],
    );
    for (const row of decided.rows) this.decidedEvents.add(decisionKey(row.user_id, row.event_id));

    await this.pool.query(`CREATE TABLE IF NOT EXISTS notification_delivery_receipts (
      delivery_key TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      provider_receipt_id TEXT,
      delivered_at TIMESTAMPTZ,
      next_retry_at TIMESTAMPTZ,
      attempts JSONB NOT NULL,
      requeue_history JSONB,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await this.pool.query(`CREATE INDEX IF NOT EXISTS notification_delivery_receipts_user_idx
      ON notification_delivery_receipts (user_id, updated_at DESC)`);

    const storedReceipts = await this.pool.query(
      `SELECT delivery_key, user_id, event_id, channel, status, provider_receipt_id,
              delivered_at, next_retry_at, attempts, requeue_history
         FROM notification_delivery_receipts
        WHERE updated_at > now() - make_interval(days => $1)`,
      [DEDUPE_RESTORE_WINDOW_DAYS],
    );
    for (const row of storedReceipts.rows) {
      this.deliveryLedger.hydrate({
        key: row.delivery_key,
        userId: row.user_id,
        eventId: row.event_id,
        channel: row.channel as DeliveryChannel,
        status: row.status,
        providerReceiptId: row.provider_receipt_id ?? undefined,
        deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : undefined,
        nextRetryAt: row.next_retry_at ? new Date(row.next_retry_at).toISOString() : undefined,
        attempts: row.attempts ?? [],
        requeueHistory: row.requeue_history ?? undefined,
      });
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool?.end();
  }

  getPreferences(userId: string): Record<OptionalNotificationCategory, boolean> {
    return { bond_updates: true, coupon_updates: true, project_reports: true, ...this.preferences.get(userId) };
  }

  async setPreferences(
    userId: string,
    updates: unknown,
    reason = 'user_request',
  ): Promise<Record<OptionalNotificationCategory, boolean>> {
    if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
      throw new BadRequestException('Preferences must be an object');
    }
    for (const [key, value] of Object.entries(updates)) {
      // Mandatory categories may never be disabled through the preferences API.
      if ((MANDATORY_NOTIFICATION_CATEGORIES as readonly string[]).includes(key)) {
        throw new BadRequestException(
          `Cannot change mandatory notification category: ${key}`,
        );
      }
      if (!OPTIONAL_NOTIFICATION_CATEGORIES.includes(key as OptionalNotificationCategory) || typeof value !== 'boolean') {
        throw new BadRequestException(`Invalid optional notification preference: ${key}`);
      }
    }

    const before = this.getPreferences(userId);
    const next = { ...before, ...(updates as Record<string, boolean>) };

    if (this.pool) {
      await this.pool.query(
        `INSERT INTO notification_preferences (user_id, preferences) VALUES ($1, $2)
         ON CONFLICT (user_id) DO UPDATE SET preferences = EXCLUDED.preferences`,
        [userId, JSON.stringify(next)],
      );
    }
    this.preferences.set(userId, next);

    // Record preference change in durable audit trail.
    await this.recordPreferenceHistory(userId, before, next, reason);

    return { ...next };
  }

  private async recordPreferenceHistory(
    userId: string,
    before: Record<OptionalNotificationCategory, boolean>,
    after: Record<OptionalNotificationCategory, boolean>,
    reason: string,
  ): Promise<void> {
    const entry: PreferenceHistoryEntry = {
      id: randomUUID(),
      userId,
      changedAt: new Date().toISOString(),
      before,
      after,
      reason,
    };
    this.preferenceHistory.push(entry);

    if (this.pool) {
      await this.pool
        .query(
          `INSERT INTO notification_preference_history
             (id, user_id, changed_at, before_prefs, after_prefs, reason)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO NOTHING`,
          [
            entry.id,
            entry.userId,
            entry.changedAt,
            JSON.stringify(entry.before),
            JSON.stringify(entry.after),
            entry.reason,
          ],
        )
        .catch((error) =>
          this.logger.error('Preference history write failed', error),
        );
    }
  }

  /**
   * Return the full preference-change history for a user, newest first.
   * Mandatory-override attempts that were rejected are NOT recorded here
   * because they never succeed; the audit trail for attempted overrides lives
   * in notification_decisions (delivered=false rows for mandatory categories).
   */
  async getPreferenceHistory(userId: string): Promise<PreferenceHistoryEntry[]> {
    if (this.pool) {
      const rows = await this.pool.query(
        `SELECT id, user_id, changed_at, before_prefs, after_prefs, reason
           FROM notification_preference_history
          WHERE user_id = $1
          ORDER BY changed_at DESC`,
        [userId],
      );
      return rows.rows.map((row) => ({
        id: row.id,
        userId: row.user_id,
        changedAt: new Date(row.changed_at).toISOString(),
        before: row.before_prefs as Record<OptionalNotificationCategory, boolean>,
        after: row.after_prefs as Record<OptionalNotificationCategory, boolean>,
        reason: row.reason as string,
      }));
    }
    return this.preferenceHistory
      .filter((e) => e.userId === userId)
      .slice()
      .reverse();
  }

  async getDecisions(userId: string): Promise<NotificationDecision[]> {
    if (this.pool) {
      const rows = await this.pool.query(
        `SELECT user_id, event_id, type, category, delivered, mandatory, decided_at
           FROM notification_decisions WHERE user_id = $1 ORDER BY id DESC`,
        [userId],
      );
      return rows.rows.map((row) => ({
        userId: row.user_id,
        eventId: row.event_id,
        type: row.type,
        category: row.category,
        delivered: row.delivered,
        mandatory: row.mandatory,
        decidedAt: new Date(row.decided_at).toISOString(),
      }));
    }
    return this.decisions
      .filter((decision) => decision.userId === userId)
      .map((decision) => ({ ...decision }));
  }

  /**
   * Decide and, if allowed, deliver one notification. Returns null when the
   * notification is suppressed by preference or is a duplicate of an event
   * already decided for this user (#410).
   */
  createNotification(data: Omit<Notification, 'id' | 'read' | 'createdAt'>): Notification | null {
    const key = decisionKey(data.userId, data.eventId);
    if (this.decidedEvents.has(key)) {
      this.logger.debug(`Duplicate notification suppressed: ${data.type} ${data.eventId}`);
      return null;
    }
    this.decidedEvents.add(key);

    const category = TYPE_CATEGORY[data.type] ?? 'bond_updates';
    const mandatory = (MANDATORY_NOTIFICATION_CATEGORIES as readonly string[]).includes(category);
    const delivered =
      mandatory || this.getPreferences(data.userId)[category as OptionalNotificationCategory];

    const decision: NotificationDecision = {
      userId: data.userId,
      eventId: data.eventId,
      type: data.type,
      category,
      delivered,
      mandatory,
      decidedAt: new Date().toISOString(),
    };
    this.decisions.push(decision);

    if (this.pool) {
      void this.pool
        .query(
          `INSERT INTO notification_decisions
             (user_id, event_id, type, category, delivered, mandatory, decided_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (user_id, event_id) DO NOTHING`,
          [
            decision.userId,
            decision.eventId,
            decision.type,
            decision.category,
            decision.delivered,
            decision.mandatory,
            decision.decidedAt,
          ],
        )
        .catch((error) =>
          this.logger.error('Notification decision audit write failed', error),
        );
    }

    if (!delivered) return null;

    const notification: Notification = {
      ...data,
      id: randomUUID(),
      read: false,
      createdAt: new Date(),
      category,
      mandatory,
    };
    this.notifications.push(notification);

    // Record an immediate in-app delivery receipt (#718).
    if (data.userId && data.eventId) {
      const now = notification.createdAt.getTime();
      const claim = this.deliveryLedger.begin(data.userId, data.eventId, 'in_app', now);
      if (!claim.duplicate) {
        const confirmed = this.deliveryLedger.confirm(
          claim.receipt.key,
          `in_app:${notification.id}`,
          now,
        );
        this.persistDeliveryReceipt(confirmed);
      }
    }

    return notification;
  }

  /**
   * Claim a deduplicated delivery slot for `(userId, eventId, channel)` (#718).
   * When `type` is provided, enforces user opt-out preferences for optional
   * categories while always permitting mandatory security/compliance/settlement alerts.
   */
  beginChannelDelivery(
    userId: string,
    eventId: string,
    channel: DeliveryChannel,
    options?: { type?: string; now?: number },
  ): ChannelDeliveryBeginResult {
    if (options?.type) {
      const category = TYPE_CATEGORY[options.type] ?? 'bond_updates';
      const mandatory = (MANDATORY_NOTIFICATION_CATEGORIES as readonly string[]).includes(category);
      const allowed =
        mandatory || this.getPreferences(userId)[category as OptionalNotificationCategory];
      if (!allowed) {
        return { suppressedByPreference: true, duplicate: false, receipt: null };
      }
    }

    const result: BeginResult = this.deliveryLedger.begin(userId, eventId, channel, options?.now);
    if (!result.duplicate) {
      this.persistDeliveryReceipt(result.receipt);
    }
    return {
      suppressedByPreference: false,
      duplicate: result.duplicate,
      receipt: result.receipt,
    };
  }

  /** Idempotently confirm a channel delivery with the downstream provider receipt id (#718). */
  confirmChannelDelivery(
    userId: string,
    eventId: string,
    channel: DeliveryChannel,
    providerReceiptId: string,
    now?: number,
  ): DeliveryReceipt {
    const key = deliveryKey(userId, eventId, channel);
    const receipt = this.deliveryLedger.confirm(key, providerReceiptId, now);
    this.persistDeliveryReceipt(receipt);
    return receipt;
  }

  /** Record a channel delivery attempt failure (transitions to failed or dead_lettered) (#718). */
  failChannelDelivery(
    userId: string,
    eventId: string,
    channel: DeliveryChannel,
    error: string,
    now?: number,
  ): DeliveryReceipt {
    const key = deliveryKey(userId, eventId, channel);
    const receipt = this.deliveryLedger.fail(key, error, now);
    this.persistDeliveryReceipt(receipt);
    return receipt;
  }

  /** Admin-only recovery path: requeue a dead-lettered delivery for one more retry (#718). */
  requeueDeadLetterDelivery(
    userId: string,
    eventId: string,
    channel: DeliveryChannel,
    actor: DeliveryReceiptActor,
    reason: string,
    now?: number,
  ): DeliveryReceipt {
    const key = deliveryKey(userId, eventId, channel);
    const receipt = this.deliveryLedger.requeueDeadLetter(key, actor, reason, now);
    this.persistDeliveryReceipt(receipt);
    return receipt;
  }

  /** O(K_u) receipt listing restricted to the recipient or an admin (#718). */
  getDeliveryReceipts(userId: string, actor: DeliveryReceiptActor): DeliveryReceipt[] {
    return this.deliveryLedger.list(userId, actor);
  }

  /** O(1) receipt fetch restricted to the recipient or an admin (#718). */
  getDeliveryReceipt(
    userId: string,
    eventId: string,
    channel: DeliveryChannel,
    actor: DeliveryReceiptActor,
  ): DeliveryReceipt {
    return this.deliveryLedger.getForActor(deliveryKey(userId, eventId, channel), actor);
  }

  /** O(K_u) delivery receipt status summary restricted to recipient or admin (#718). */
  getDeliveryReceiptSummary(
    userId: string,
    actor: DeliveryReceiptActor,
  ): DeliveryReceiptSummary {
    return this.deliveryLedger.summarize(userId, actor);
  }

  private persistDeliveryReceipt(receipt: DeliveryReceipt): void {
    if (!this.pool) return;
    void this.pool
      .query(
        `INSERT INTO notification_delivery_receipts
           (delivery_key, user_id, event_id, channel, status, provider_receipt_id,
            delivered_at, next_retry_at, attempts, requeue_history, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
         ON CONFLICT (delivery_key) DO UPDATE SET
           status = EXCLUDED.status,
           provider_receipt_id = EXCLUDED.provider_receipt_id,
           delivered_at = EXCLUDED.delivered_at,
           next_retry_at = EXCLUDED.next_retry_at,
           attempts = EXCLUDED.attempts,
           requeue_history = EXCLUDED.requeue_history,
           updated_at = now()`,
        [
          receipt.key,
          receipt.userId,
          receipt.eventId,
          receipt.channel,
          receipt.status,
          receipt.providerReceiptId ?? null,
          receipt.deliveredAt ?? null,
          receipt.nextRetryAt ?? null,
          JSON.stringify(receipt.attempts),
          receipt.requeueHistory ? JSON.stringify(receipt.requeueHistory) : null,
        ],
      )
      .catch((error) =>
        this.logger.error('Notification delivery receipt write failed', error),
      );
  }

  getNotifications(userId: string, query: NotificationQuery = {}): Notification[] {
    return this.notifications
      .filter((n) => n.userId === userId)
      .filter((n) => (query.unreadOnly ? !n.read : true))
      .filter((n) => (query.type ? n.type === query.type : true))
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  /** Count unread notifications for a user's inbox. */
  countUnread(userId: string): number {
    return this.notifications.filter((n) => n.userId === userId && !n.read).length;
  }

  markAsRead(userId: string, id: string, now: Date = new Date()): Notification | null {
    const notification = this.notifications.find(
      (n) => n.id === id && n.userId === userId,
    );
    if (notification && !notification.read) {
      notification.read = true;
      notification.readAt = now.toISOString();
    }
    return notification ?? null;
  }

  /** Mark a whole inbox read. Returns how many changed, so a repeat call is a visible no-op. */
  markAllAsRead(userId: string, now: Date = new Date()): number {
    const at = now.toISOString();
    let changed = 0;
    for (const notification of this.notifications) {
      if (notification.userId !== userId || notification.read) continue;
      notification.read = true;
      notification.readAt = at;
      changed += 1;
    }
    return changed;
  }
}
