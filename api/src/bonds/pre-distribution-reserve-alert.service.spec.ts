import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { LiabilityReserveAlertService } from './liability-reserve-alert.service';
import { PreDistributionReserveAlertService } from './pre-distribution-reserve-alert.service';
import { NotificationsService } from '../notifications/notifications.service';

describe('PreDistributionReserveAlertService (#613)', () => {
  let alertService: LiabilityReserveAlertService;
  let preDistService: PreDistributionReserveAlertService;
  let notificationsService: Partial<NotificationsService>;
  let sentNotifications: any[];

  const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);
  const withinWindowTs = new Date(nowMs + 6 * 3600 * 1000).toISOString(); // 6h ahead (<24h lead)
  const outsideWindowTs = new Date(nowMs + 72 * 3600 * 1000).toISOString(); // 72h ahead (>24h lead)

  beforeEach(() => {
    sentNotifications = [];
    notificationsService = {
      createNotification: jest.fn().mockImplementation((payload) => {
        sentNotifications.push(payload);
        return { id: 'notif-1', ...payload, createdAt: new Date() };
      }),
    };
    alertService = new LiabilityReserveAlertService(
      notificationsService as NotificationsService,
    );
    preDistService = new PreDistributionReserveAlertService(
      alertService,
      notificationsService as NotificationsService,
    );
  });

  describe('Normal Path', () => {
    it('marks scheduled distribution READY when reserves fully cover obligation', async () => {
      const result = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 10,
          periodIndex: 1,
          scheduledAt: withinWindowTs,
          requiredAmount: 5_000_000n,
          availableReserves: 5_500_000n,
        },
        nowMs,
      );

      expect(result.sufficient).toBe(true);
      expect(result.status).toBe('READY');
      expect(result.shortfall).toBe('0');
      expect(result.coverageBps).toBe(10000);
      expect(result.alert).toBeNull();
      await expect(preDistService.assertDistributionReady(10, 1)).resolves.toEqual(result);
    });

    it('raises alert and blocks distribution when reserves are critically insufficient', async () => {
      const result = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 11,
          periodIndex: 2,
          scheduledAt: withinWindowTs,
          requiredAmount: { principalLiability: 0n, couponLiability: 10_000_000n },
          availableReserves: { escrowBalance: 6_000_000n, bufferBalance: 1_000_000n },
        },
        nowMs,
      );

      expect(result.sufficient).toBe(false);
      expect(result.status).toBe('BLOCKED_DEFICIT');
      expect(result.shortfall).toBe('3000000');
      expect(result.coverageBps).toBe(7000);
      expect(result.alert?.severity).toBe('CRITICAL_DEFICIT');
      expect(sentNotifications.some((n) => n.eventId.startsWith('pre-dist-alert-11-2-'))).toBe(true);

      await expect(preDistService.assertDistributionReady(11, 2)).rejects.toThrow(ConflictException);
    });

    it('auto-resolves alert and marks distribution READY after reserve replenishment', async () => {
      await preDistService.evaluateScheduledDistribution(
        {
          bondId: 12,
          periodIndex: 0,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000_000n,
          availableReserves: 7_500_000n,
        },
        nowMs,
      );

      const replenished = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 12,
          periodIndex: 0,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000_000n,
          availableReserves: 10_000_000n,
        },
        nowMs + 60_000,
      );

      expect(replenished.sufficient).toBe(true);
      expect(replenished.status).toBe('READY');
      expect(replenished.alert?.status).toBe('RESOLVED');
      expect(await alertService.getActiveAlert(12)).toBeNull();
    });

    it('defers alerting when distribution is outside lead-time window', async () => {
      const result = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 13,
          periodIndex: 1,
          scheduledAt: outsideWindowTs,
          leadTimeSeconds: 86_400,
          requiredAmount: 10_000_000n,
          availableReserves: 5_000_000n,
        },
        nowMs,
      );

      expect(result.withinAlertWindow).toBe(false);
      expect(result.sufficient).toBe(false);
      expect(result.alert).toBeNull();
      expect(await alertService.getActiveAlert(13)).toBeNull();
    });
  });

  describe('Failure Path & Isolation', () => {
    it('rejects negative values, invalid bondId, and invalid timestamps', async () => {
      await expect(
        preDistService.evaluateScheduledDistribution(
          {
            bondId: 0,
            periodIndex: 0,
            scheduledAt: withinWindowTs,
            requiredAmount: 100n,
            availableReserves: 100n,
          },
          nowMs,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        preDistService.evaluateScheduledDistribution(
          {
            bondId: 14,
            periodIndex: 0,
            scheduledAt: 'not-a-date',
            requiredAmount: 100n,
            availableReserves: 100n,
          },
          nowMs,
        ),
      ).rejects.toThrow(BadRequestException);

      await expect(
        preDistService.evaluateScheduledDistribution(
          {
            bondId: 14,
            periodIndex: 0,
            scheduledAt: withinWindowTs,
            requiredAmount: -1n,
            availableReserves: 100n,
          },
          nowMs,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('fails closed on assertDistributionReady when no check was executed', async () => {
      await expect(preDistService.assertDistributionReady(999, 0)).rejects.toThrow(NotFoundException);
    });

    it('isolates malformed schedule entries during batch scan', async () => {
      const summary = await preDistService.scanUpcomingDistributions(
        [
          {
            bondId: 15,
            periodIndex: 0,
            scheduledAt: withinWindowTs,
            requiredAmount: 1_000n,
            availableReserves: 1_000n,
          },
          {
            bondId: -5, // invalid
            periodIndex: 0,
            scheduledAt: withinWindowTs,
            requiredAmount: 1_000n,
            availableReserves: 500n,
          },
          {
            bondId: 16,
            periodIndex: 0,
            scheduledAt: withinWindowTs,
            requiredAmount: 1_000n,
            availableReserves: 400n,
          },
        ],
        nowMs,
      );

      expect(summary.evaluated).toBe(2);
      expect(summary.sufficient).toBe(1);
      expect(summary.alerted).toBe(1);
      expect(summary.errors).toHaveLength(1);
      expect(summary.errors[0].bondId).toBe(-5);
    });
  });

  describe('Retry & Escalation Path', () => {
    it('retries idempotently under same severity without duplicating alert IDs', async () => {
      const first = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 20,
          periodIndex: 1,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000n,
          availableReserves: 8_500n,
        },
        nowMs,
      );
      const second = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 20,
          periodIndex: 1,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000n,
          availableReserves: 8_400n,
        },
        nowMs + 5_000,
      );

      expect(second.checkAttempts).toBe(2);
      expect(second.alert?.alertId).toBe(first.alert?.alertId);
      expect(second.alert?.retryCount).toBe(1);
    });

    it('escalates severity and supersedes previous alert when reserves drop sharply', async () => {
      const warn = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 21,
          periodIndex: 1,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000n,
          availableReserves: 8_500n,
        },
        nowMs,
      );
      const critical = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 21,
          periodIndex: 1,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000n,
          availableReserves: 6_000n,
        },
        nowMs + 10_000,
      );

      expect(critical.alert?.severity).toBe('CRITICAL_DEFICIT');
      expect(critical.alert?.alertId).not.toBe(warn.alert?.alertId);
      expect(critical.status).toBe('BLOCKED_DEFICIT');
    });
  });

  describe('Authorization & Rollback Path', () => {
    it('requires acknowledged alert and authorized role to approve or revoke override', async () => {
      const check = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 30,
          periodIndex: 3,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000n,
          availableReserves: 7_500n,
        },
        nowMs,
      );

      // Unauthorized role rejected
      await expect(
        preDistService.approveDeficitOverride(30, 3, {
          actor: 'mallory',
          role: 'investor',
          reason: 'bypass',
        }),
      ).rejects.toThrow(ForbiddenException);

      // Unacknowledged alert cannot be overridden
      await expect(
        preDistService.approveDeficitOverride(30, 3, {
          actor: 'ops-admin',
          role: 'settlement_admin',
          reason: 'pending transfer',
        }),
      ).rejects.toThrow(BadRequestException);

      await alertService.acknowledgeAlert(check.alert!.alertId, {
        actor: 'risk-1',
        role: 'risk_officer',
        note: 'Treasury wire in transit',
      });

      const approved = await preDistService.approveDeficitOverride(30, 3, {
        actor: 'ops-admin',
        role: 'settlement_admin',
        reason: 'Treasury wire in transit',
      });
      expect(approved.status).toBe('OVERRIDE_APPROVED');
      await expect(preDistService.assertDistributionReady(30, 3)).resolves.toMatchObject({
        status: 'OVERRIDE_APPROVED',
      });

      // Rollback: revoke override restores block
      const revoked = await preDistService.revokeDeficitOverride(30, 3, {
        actor: 'ops-admin',
        role: 'settlement_admin',
      });
      expect(revoked.status).toBe('BLOCKED_DEFICIT');
      await expect(preDistService.assertDistributionReady(30, 3)).rejects.toThrow(ConflictException);
    });

    it('forbids override during EMERGENCY_INSOLVENCY', async () => {
      const check = await preDistService.evaluateScheduledDistribution(
        {
          bondId: 31,
          periodIndex: 0,
          scheduledAt: withinWindowTs,
          requiredAmount: 10_000n,
          availableReserves: 3_000n, // 30% -> EMERGENCY_INSOLVENCY
        },
        nowMs,
      );
      await alertService.acknowledgeAlert(check.alert!.alertId, {
        actor: 'risk-1',
        role: 'risk_officer',
      });

      await expect(
        preDistService.approveDeficitOverride(31, 0, {
          actor: 'admin',
          role: 'admin',
          reason: 'force',
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('Financial Invariants', () => {
    it('preserves shortfall conservation and [0, 10000] coverage bounds', async () => {
      const cases = [
        { req: 10_000n, res: 12_000n },
        { req: 10_000n, res: 10_000n },
        { req: 10_000n, res: 8_250n },
        { req: 10_000n, res: 0n },
        { req: 0n, res: 0n },
      ];
      for (let i = 0; i < cases.length; i++) {
        const { req, res } = cases[i];
        const out = await preDistService.evaluateScheduledDistribution(
          {
            bondId: 40 + i,
            periodIndex: 0,
            scheduledAt: withinWindowTs,
            requiredAmount: req,
            availableReserves: res,
          },
          nowMs,
        );
        const expectedShortfall = req > res ? req - res : 0n;
        expect(out.shortfall).toBe(expectedShortfall.toString());
        expect(out.coverageBps).toBeGreaterThanOrEqual(0);
        expect(out.coverageBps).toBeLessThanOrEqual(10000);
      }
    });
  });
});
