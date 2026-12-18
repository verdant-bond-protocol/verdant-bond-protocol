import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import {
  DeliveryReceiptError,
  DeliveryReceiptLedger,
  deliveryKey,
} from './delivery-receipts';
import { NotificationsService } from './notifications.service';
import { NotificationsController } from './notifications.controller';
import { Role } from '../auth/rbac';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';

const T0 = Date.parse('2026-06-01T00:00:00.000Z');

function reqFor(walletAddress: string, roles: string[] = []): AuthenticatedRequest {
  return {
    user: { walletAddress, roles },
  } as unknown as AuthenticatedRequest;
}

describe('Notification deduplication and delivery receipts (#718)', () => {
  describe('DeliveryReceiptLedger advanced indexing, backoff, eviction, and recovery', () => {
    it('supports O(1) provider receipt lookup and rejects providerReceiptId reuse across deliveries', () => {
      const ledger = new DeliveryReceiptLedger();
      const a = ledger.begin('u1', 'evt-1', 'email', T0);
      ledger.confirm(a.receipt.key, 'smtp-msg-99', T0 + 10);

      const found = ledger.findByProviderReceiptId('smtp-msg-99', { id: 'u1' });
      expect(found?.eventId).toBe('evt-1');
      expect(() => ledger.findByProviderReceiptId('smtp-msg-99', { id: 'u2' })).toThrow(
        DeliveryReceiptError,
      );

      const b = ledger.begin('u1', 'evt-2', 'email', T0 + 20);
      expect(() => ledger.confirm(b.receipt.key, 'smtp-msg-99', T0 + 30)).toThrow(
        /already bound to another delivery/,
      );
    });

    it('enforces exponential backoff between failed retries when baseRetryDelayMs is configured', () => {
      const ledger = new DeliveryReceiptLedger({
        maxAttempts: 3,
        baseRetryDelayMs: 1_000,
        maxRetryDelayMs: 5_000,
      });

      const first = ledger.begin('u1', 'evt-bo', 'webhook', T0);
      const failed1 = ledger.fail(first.receipt.key, 'HTTP 502', T0 + 100);
      expect(failed1.status).toBe('failed');
      expect(failed1.nextRetryAt).toBe(new Date(T0 + 1_100).toISOString());

      // Too early: rejected with backoff error
      expect(() => ledger.begin('u1', 'evt-bo', 'webhook', T0 + 500)).toThrow(
        expect.objectContaining({ code: 'backoff' }),
      );

      // At/after nextRetryAt: retry proceeds
      const second = ledger.begin('u1', 'evt-bo', 'webhook', T0 + 1_100);
      expect(second.duplicate).toBe(false);
      expect(second.receipt.attempts).toHaveLength(2);

      // Second failure doubles backoff to 2000ms
      const failed2 = ledger.fail(second.receipt.key, 'HTTP 503', T0 + 1_200);
      expect(failed2.nextRetryAt).toBe(new Date(T0 + 3_200).toISOString());
    });

    it('immediately reclaims a timed-out pending delivery even when exponential backoff is enabled', () => {
      const ledger = new DeliveryReceiptLedger({
        maxAttempts: 3,
        pendingTimeoutMs: 1_000,
        baseRetryDelayMs: 5_000,
        maxRetryDelayMs: 30_000,
      });

      ledger.begin('u1', 'evt-timeout', 'webhook', T0);
      const reclaimed = ledger.begin('u1', 'evt-timeout', 'webhook', T0 + 1_500);
      expect(reclaimed.duplicate).toBe(false);
      expect(reclaimed.receipt.status).toBe('pending');
      expect(reclaimed.receipt.attempts).toHaveLength(2);
      expect(reclaimed.receipt.attempts[0].error).toBe('pending timeout');
    });

    it('allows admin requeue recovery on dead-lettered receipts and prevents requeuing delivered ones', () => {
      const ledger = new DeliveryReceiptLedger({ maxAttempts: 1 });
      const { receipt } = ledger.begin('u1', 'evt-dlq', 'email', T0);
      ledger.fail(receipt.key, 'SMTP down', T0 + 50);
      expect(receipt.status).toBe('dead_lettered');

      // Non-admin cannot requeue
      expect(() =>
        ledger.requeueDeadLetter(receipt.key, { id: 'u1' }, 'retry please', T0 + 100),
      ).toThrow(expect.objectContaining({ code: 'forbidden' }));

      // Admin requeues with reason
      const requeued = ledger.requeueDeadLetter(
        receipt.key,
        { id: 'admin-1', isAdmin: true },
        'SMTP provider recovered',
        T0 + 100,
      );
      expect(requeued.status).toBe('failed');
      expect(requeued.requeueHistory).toHaveLength(1);

      const retried = ledger.begin('u1', 'evt-dlq', 'email', T0 + 200);
      expect(retried.duplicate).toBe(false);
      const delivered = ledger.confirm(receipt.key, 'smtp-ok-1', T0 + 300);
      expect(delivered.status).toBe('delivered');

      // Delivered receipt cannot be requeued
      expect(() =>
        ledger.requeueDeadLetter(
          receipt.key,
          { id: 'admin-1', isAdmin: true },
          'duplicate send',
          T0 + 400,
        ),
      ).toThrow(expect.objectContaining({ code: 'conflict' }));
    });

    it('bounds memory by evicting oldest terminal receipts while preserving pending/failed ones', () => {
      const ledger = new DeliveryReceiptLedger({ maxReceipts: 2 });
      const first = ledger.begin('u1', 'evt-1', 'email', T0);
      ledger.confirm(first.receipt.key, 'p-1', T0 + 1);
      // Second stays pending
      const second = ledger.begin('u1', 'evt-2', 'email', T0 + 2);
      // Third evicts the oldest terminal receipt (evt-1), not pending evt-2
      ledger.begin('u1', 'evt-3', 'email', T0 + 3);

      expect(ledger.size).toBe(2);
      expect(ledger.get(first.receipt.key)).toBeUndefined();
      expect(ledger.get(second.receipt.key)?.status).toBe('pending');
    });

    it('rejects unsupported channels and invalid constructor bounds', () => {
      const ledger = new DeliveryReceiptLedger();
      expect(() => ledger.begin('u1', 'evt-1', 'sms' as any, T0)).toThrow(
        expect.objectContaining({ code: 'invalid' }),
      );
      expect(() => new DeliveryReceiptLedger({ maxReceipts: 0 })).toThrow();
      expect(() =>
        new DeliveryReceiptLedger({ baseRetryDelayMs: 5000, maxRetryDelayMs: 1000 }),
      ).toThrow();
    });
  });

  describe('NotificationsService & NotificationsController vertical slice', () => {
    let service: NotificationsService;
    let controller: NotificationsController;

    beforeEach(() => {
      service = new NotificationsService();
      controller = new NotificationsController(service);
    });

    describe('normal paths', () => {
      it('automatically creates and confirms an in_app delivery receipt on createNotification', () => {
        const notif = service.createNotification({
          userId: 'GWALLET1',
          type: 'BOND_ISSUED',
          message: 'Bond #1 issued',
          eventId: 'evt-bond-1',
        });
        expect(notif).not.toBeNull();

        // Duplicate notification is suppressed at decision layer
        expect(
          service.createNotification({
            userId: 'GWALLET1',
            type: 'BOND_ISSUED',
            message: 'Bond #1 issued',
            eventId: 'evt-bond-1',
          }),
        ).toBeNull();

        const receipts = controller.getDeliveryReceipts(reqFor('GWALLET1'));
        expect(receipts).toHaveLength(1);
        expect(receipts[0]).toMatchObject({
          userId: 'GWALLET1',
          eventId: 'evt-bond-1',
          channel: 'in_app',
          status: 'delivered',
          providerReceiptId: `in_app:${notif!.id}`,
        });

        const summary = controller.getDeliveryReceiptSummary(reqFor('GWALLET1'));
        expect(summary).toEqual({
          total: 1,
          pending: 0,
          delivered: 1,
          failed: 0,
          deadLettered: 0,
          totalAttempts: 1,
        });
      });

      it('deduplicates multi-channel delivery per (user, event, channel) and respects user preferences', async () => {
        const adminReq = reqFor('GADMIN', [Role.MAINTAINER]);

        await service.setPreferences('GWALLET1', { coupon_updates: false });
        const suppressed = controller.beginChannelDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-c1',
          channel: 'email',
          type: 'COUPON_DISTRIBUTED',
        });
        expect(suppressed).toEqual({
          suppressedByPreference: true,
          duplicate: false,
          receipt: null,
        });

        // Mandatory security alert overrides opt-out
        const claim1 = controller.beginChannelDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-sec-1',
          channel: 'email',
          type: 'SECURITY_ALERT',
        });
        expect(claim1.suppressedByPreference).toBe(false);
        expect(claim1.duplicate).toBe(false);

        // Concurrent/duplicate claim while pending is suppressed
        const dup = controller.beginChannelDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-sec-1',
          channel: 'email',
          type: 'SECURITY_ALERT',
        });
        expect(dup.duplicate).toBe(true);

        // Confirm idempotently
        const confirmed1 = controller.confirmChannelDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-sec-1',
          channel: 'email',
          providerReceiptId: 'ses-101',
        });
        const confirmed2 = controller.confirmChannelDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-sec-1',
          channel: 'email',
          providerReceiptId: 'ses-101',
        });
        expect(confirmed1.status).toBe('delivered');
        expect(confirmed2.deliveredAt).toBe(confirmed1.deliveredAt);
      });
    });

    describe('failure and retry paths', () => {
      it('maps missing, invalid, conflicting, and dead-lettered receipt errors to HTTP exceptions and supports requeue recovery', () => {
        const adminReq = reqFor('GADMIN', [Role.MAINTAINER]);

        expect(() =>
          controller.confirmChannelDelivery(adminReq, {
            userId: 'GWALLET1',
            eventId: 'missing',
            channel: 'webhook',
            providerReceiptId: 'wh-1',
          }),
        ).toThrow(NotFoundException);

        expect(() =>
          controller.beginChannelDelivery(adminReq, {
            userId: '',
            eventId: 'evt-bad',
            channel: 'email',
          }),
        ).toThrow(BadRequestException);

        // Fail 3 times (default maxAttempts = 3) -> dead_lettered
        for (let i = 0; i < 3; i++) {
          const claim = controller.beginChannelDelivery(adminReq, {
            userId: 'GWALLET1',
            eventId: 'evt-flaky',
            channel: 'webhook',
          });
          expect(claim.duplicate).toBe(false);
          controller.failChannelDelivery(adminReq, {
            userId: 'GWALLET1',
            eventId: 'evt-flaky',
            channel: 'webhook',
            error: `HTTP 503 attempt ${i + 1}`,
          });
        }

        // Subsequent begin throws ConflictException (dead_lettered)
        expect(() =>
          controller.beginChannelDelivery(adminReq, {
            userId: 'GWALLET1',
            eventId: 'evt-flaky',
            channel: 'webhook',
          }),
        ).toThrow(ConflictException);

        // Admin requeues dead-lettered delivery and retry succeeds
        const requeued = controller.requeueDeadLetterDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-flaky',
          channel: 'webhook',
          reason: 'downstream webhook endpoint restored',
        });
        expect(requeued.status).toBe('failed');

        const retryClaim = controller.beginChannelDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-flaky',
          channel: 'webhook',
        });
        expect(retryClaim.duplicate).toBe(false);

        const finalReceipt = controller.confirmChannelDelivery(adminReq, {
          userId: 'GWALLET1',
          eventId: 'evt-flaky',
          channel: 'webhook',
          providerReceiptId: 'wh-delivered-4',
        });
        expect(finalReceipt.status).toBe('delivered');
        expect(finalReceipt.attempts).toHaveLength(4);

        // Conflicting second confirm fails with ConflictException
        expect(() =>
          controller.confirmChannelDelivery(adminReq, {
            userId: 'GWALLET1',
            eventId: 'evt-flaky',
            channel: 'webhook',
            providerReceiptId: 'wh-different-id',
          }),
        ).toThrow(ConflictException);
      });
    });

    describe('authorization paths', () => {
      it('enforces recipient-or-admin access for reading receipts and admin-only access for delivery mutations', () => {
        service.createNotification({
          userId: 'GWALLET1',
          type: 'BOND_ISSUED',
          message: 'Hello',
          eventId: 'evt-auth-1',
        });

        // Owner can read
        expect(controller.getDeliveryReceipts(reqFor('GWALLET1'))).toHaveLength(1);
        // Maintainer can read another user's receipts
        expect(
          controller.getDeliveryReceipts(reqFor('GADMIN', [Role.MAINTAINER]), 'GWALLET1'),
        ).toHaveLength(1);
        // Another regular user is forbidden
        expect(() =>
          controller.getDeliveryReceipts(reqFor('GWALLET2'), 'GWALLET1'),
        ).toThrow(ForbiddenException);
        expect(() =>
          controller.getDeliveryReceiptSummary(reqFor('GWALLET2'), 'GWALLET1'),
        ).toThrow(ForbiddenException);

        // Regular user cannot begin, confirm, fail, or requeue deliveries
        const userReq = reqFor('GWALLET1');
        expect(() =>
          controller.beginChannelDelivery(userReq, {
            userId: 'GWALLET1',
            eventId: 'evt-x',
            channel: 'email',
          }),
        ).toThrow(ForbiddenException);
        expect(() =>
          controller.confirmChannelDelivery(userReq, {
            userId: 'GWALLET1',
            eventId: 'evt-auth-1',
            channel: 'in_app',
            providerReceiptId: 'x',
          }),
        ).toThrow(ForbiddenException);
        expect(() =>
          controller.failChannelDelivery(userReq, {
            userId: 'GWALLET1',
            eventId: 'evt-auth-1',
            channel: 'in_app',
            error: 'err',
          }),
        ).toThrow(ForbiddenException);
        expect(() =>
          controller.requeueDeadLetterDelivery(userReq, {
            userId: 'GWALLET1',
            eventId: 'evt-auth-1',
            channel: 'in_app',
            reason: 'nope',
          }),
        ).toThrow(ForbiddenException);

        // Direct service getDeliveryReceipt also enforces recipient-or-admin
        expect(() =>
          service.getDeliveryReceipt('GWALLET1', 'evt-auth-1', 'in_app', { id: 'GWALLET2' }),
        ).toThrow(DeliveryReceiptError);
        expect(
          service.getDeliveryReceipt('GWALLET1', 'evt-auth-1', 'in_app', { id: 'GWALLET1' }).key,
        ).toBe(deliveryKey('GWALLET1', 'evt-auth-1', 'in_app'));
      });
    });
  });
});
