import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { LiabilityReserveAlertService } from './liability-reserve-alert.service';
import { NotificationsService } from '../notifications/notifications.service';
import { OpsService } from '../ops/ops.service';

/**
 * Reserve-to-liability breach alerting (#782).
 *
 * Uses the real NotificationsService so the dedupe assertions cover the whole
 * path an operator sees: one page per breach, not one page per evaluation.
 */
describe('Reserve-to-liability breach alerting (#782)', () => {
  let notifications: NotificationsService;
  let alerts: LiabilityReserveAlertService;

  const adminPages = () => notifications.getNotifications('admin');

  beforeEach(() => {
    delete process.env.DATABASE_URL;
    notifications = new NotificationsService();
    alerts = new LiabilityReserveAlertService(notifications, undefined, {
      warningThresholdBps: 9000,
      criticalThresholdBps: 8000,
      emergencyThresholdBps: 5000,
    });
  });

  describe('normal path: breach boundary', () => {
    it('fires when reserves fall one stroop below liabilities, never at or above', async () => {
      expect(await alerts.evaluateFunding(1, 1_000_000n, 1_000_000n)).toBeNull();
      expect(await alerts.evaluateFunding(1, 1_000_000n, 1_000_001n)).toBeNull();
      expect(adminPages()).toHaveLength(0);

      const breach = await alerts.evaluateFunding(1, 1_000_000n, 999_999n);
      expect(breach).toMatchObject({ status: 'ACTIVE', severity: 'WARNING', shortfall: '1', coverageBps: 9999 });
      expect(adminPages()).toHaveLength(1);
      expect(adminPages()[0].message).toContain('Bond 1 reserve deficit');
    });

    it('classifies tier boundaries inclusively (<= threshold is the worse tier)', async () => {
      const at = async (bondId: number, reserves: bigint) =>
        (await alerts.evaluateFunding(bondId, 10_000n, reserves))!.severity;
      expect(await at(10, 8_001n)).toBe('WARNING');
      expect(await at(11, 8_000n)).toBe('CRITICAL_DEFICIT');
      expect(await at(12, 5_001n)).toBe('CRITICAL_DEFICIT');
      expect(await at(13, 5_000n)).toBe('EMERGENCY_INSOLVENCY');
      expect(await at(14, 0n)).toBe('EMERGENCY_INSOLVENCY');
    });

    it('evaluates the on-chain redemption_coverage view (principal due vs funded pool)', async () => {
      const alert = await alerts.evaluateRedemptionCoverage(7, {
        totalPrincipalDue: '5000000',
        fundedAmount: '3500000',
      });
      expect(alert).toMatchObject({
        bondId: 7,
        totalLiabilities: '5000000',
        availableReserves: '3500000',
        shortfall: '1500000',
        coverageBps: 7000,
        severity: 'CRITICAL_DEFICIT',
      });

      // Pool funded to exactly cover principal due -> auto-resolve.
      const healed = await alerts.evaluateRedemptionCoverage(7, {
        totalPrincipalDue: 5_000_000n,
        fundedAmount: 5_000_000n,
      });
      expect(healed).toMatchObject({ alertId: alert!.alertId, status: 'RESOLVED', shortfall: '0' });
      expect(await alerts.getActiveAlert(7)).toBeNull();
    });

    it('keeps bonds independent', async () => {
      await alerts.evaluateFunding(1, 100n, 50n);
      await alerts.evaluateFunding(2, 100n, 100n);
      expect(await alerts.getActiveAlert(1)).not.toBeNull();
      expect(await alerts.getActiveAlert(2)).toBeNull();
    });
  });

  describe('retry path: deduplication', () => {
    it('re-observing the same breach updates the alert but pages only once', async () => {
      const first = await alerts.evaluateFunding(3, 10_000_000n, 8_500_000n);
      for (let i = 0; i < 5; i++) {
        await alerts.evaluateFunding(3, 10_000_000n, 8_500_000n - BigInt(i));
      }
      const current = await alerts.getActiveAlert(3);
      expect(current!.alertId).toBe(first!.alertId);
      expect(current!.retryCount).toBe(5);
      expect(current!.availableReserves).toBe('8499996');
      expect(adminPages()).toHaveLength(1);
      expect(await alerts.listAlerts({ bondId: 3 })).toHaveLength(1);
    });

    it('an escalation opens a new alert and pages exactly once more', async () => {
      const warning = await alerts.evaluateFunding(4, 10_000n, 8_500n);
      const critical = await alerts.evaluateFunding(4, 10_000n, 7_000n);
      await alerts.evaluateFunding(4, 10_000n, 6_900n);
      expect(critical!.alertId).not.toBe(warning!.alertId);
      expect((await alerts.getAlert(warning!.alertId)).status).toBe('RESOLVED');
      expect(adminPages()).toHaveLength(2);
    });

    it('a de-escalation keeps the alert and its acknowledgment, without paging', async () => {
      const critical = await alerts.evaluateFunding(5, 10_000n, 7_000n);
      await alerts.acknowledgeAlert(critical!.alertId, { actor: 'ops-1', role: 'operator' });

      const eased = await alerts.evaluateFunding(5, 10_000n, 8_500n);
      expect(eased!.alertId).toBe(critical!.alertId);
      expect(eased!.severity).toBe('WARNING');
      expect(eased!.status).toBe('ACKNOWLEDGED');
      expect(eased!.shortfall).toBe('1500');
      expect(eased!.auditTrail.map((e) => e.action)).toEqual(['TRIGGERED', 'ACKNOWLEDGED', 'DEESCALATED']);
      expect(adminPages()).toHaveLength(1);
    });

    it('a breach that recurs after recovery is a new incident and pages again', async () => {
      const first = await alerts.evaluateFunding(6, 100n, 50n);
      await alerts.evaluateFunding(6, 100n, 100n);
      const second = await alerts.evaluateFunding(6, 100n, 40n);
      expect(second!.alertId).not.toBe(first!.alertId);
      expect(adminPages()).toHaveLength(2);
    });

    it('a notification outage does not lose the alert', async () => {
      jest.spyOn(notifications, 'createNotification').mockImplementationOnce(() => {
        throw new Error('notification store down');
      });
      const alert = await alerts.evaluateFunding(8, 100n, 10n);
      expect(alert!.status).toBe('ACTIVE');
      expect(await alerts.getActiveAlert(8)).not.toBeNull();
    });
  });

  describe('failure path', () => {
    it('rejects non-integer coverage amounts without touching state', async () => {
      await expect(
        alerts.evaluateRedemptionCoverage(9, { totalPrincipalDue: '1.5', fundedAmount: '0' }),
      ).rejects.toThrow(BadRequestException);
      await expect(
        alerts.evaluateRedemptionCoverage(9, { totalPrincipalDue: '100', fundedAmount: '-1' }),
      ).rejects.toThrow(BadRequestException);
      expect(await alerts.listAlerts({ bondId: 9 })).toHaveLength(0);
      expect(adminPages()).toHaveLength(0);
    });
  });

  describe('authorization path', () => {
    it('only resolve-capable roles can close a breach, and only with full replenishment', async () => {
      const alert = await alerts.evaluateFunding(20, 1_000n, 600n);
      await expect(
        alerts.resolveAlert(alert!.alertId, { actor: 'x', role: 'operator', replenishedAmount: 400n }),
      ).rejects.toThrow(ForbiddenException);
      await expect(
        alerts.resolveAlert(alert!.alertId, { actor: 'x', role: 'admin', replenishedAmount: 399n }),
      ).rejects.toThrow(BadRequestException);
      expect((await alerts.getActiveAlert(20))!.status).toBe('ACTIVE');
      await alerts.resolveAlert(alert!.alertId, { actor: 'x', role: 'admin', replenishedAmount: 400n });
      expect(await alerts.getActiveAlert(20)).toBeNull();
    });
  });

  describe('breach summary and ops dashboard', () => {
    it('summarises open breaches worst-first with the aggregate shortfall', async () => {
      await alerts.evaluateFunding(30, 1_000n, 900n); // WARNING, shortfall 100
      await alerts.evaluateFunding(31, 1_000n, 100n); // EMERGENCY, shortfall 900
      const crit = await alerts.evaluateFunding(32, 1_000n, 700n); // CRITICAL, shortfall 300
      await alerts.acknowledgeAlert(crit!.alertId, { actor: 'r', role: 'risk_officer' });
      await alerts.evaluateFunding(33, 1_000n, 500n);
      await alerts.evaluateFunding(33, 1_000n, 1_000n); // resolved: excluded

      const summary = await alerts.getBreachSummary();
      expect(summary.activeCount).toBe(2);
      expect(summary.acknowledgedCount).toBe(1);
      expect(summary.worstSeverity).toBe('EMERGENCY_INSOLVENCY');
      expect(summary.totalShortfall).toBe('1300');
      expect(summary.alerts.map((a) => a.bondId)).toEqual([31, 32, 30]);
    });

    it('reports an empty, adequate summary when nothing is breached', async () => {
      await expect(alerts.getBreachSummary()).resolves.toEqual({
        activeCount: 0,
        acknowledgedCount: 0,
        worstSeverity: 'ADEQUATE',
        totalShortfall: '0',
        alerts: [],
      });
    });

    const opsWith = (reserveAlerts?: LiabilityReserveAlertService) =>
      new OpsService(
        { findMany: jest.fn().mockResolvedValue({ data: [], meta: { total: 0 } }) } as any,
        { listMismatches: jest.fn().mockResolvedValue([]) } as any,
        { getStore: () => ({ getLastReconciled: () => Date.now() }) } as any,
        { findAll: jest.fn().mockResolvedValue({ meta: { total: 0 } }) } as any,
        reserveAlerts,
      );

    it('surfaces open breaches on the ops dashboard', async () => {
      const ops = opsWith(alerts);
      expect((await ops.getDashboard()).indicators.reserves.status).toBe('healthy');

      const warning = await alerts.evaluateFunding(40, 1_000n, 950n);
      let dashboard = await ops.getDashboard();
      expect(dashboard.indicators.reserves.status).toBe('degraded');
      expect(dashboard.unresolvedExceptions).toEqual([
        expect.objectContaining({
          id: warning!.alertId,
          source: 'reserves/liability_coverage',
          severity: 'WARNING',
        }),
      ]);

      await alerts.evaluateFunding(41, 1_000n, 100n);
      dashboard = await ops.getDashboard();
      expect(dashboard.indicators.reserves.status).toBe('unhealthy');
      expect(dashboard.indicators.reserves.description).toContain('total shortfall 950');
      expect(dashboard.unresolvedExceptions[0].severity).toBe('EMERGENCY_INSOLVENCY');
    });

    it('marks the indicator unhealthy when the alert store cannot be read', async () => {
      jest.spyOn(alerts, 'getBreachSummary').mockRejectedValueOnce(new Error('boom'));
      expect((await opsWith(alerts).getDashboard()).indicators.reserves.status).toBe('unhealthy');
    });

    it('reports alerting as not configured rather than healthy when the service is absent', async () => {
      expect((await opsWith(undefined).getDashboard()).indicators.reserves).toEqual({
        status: 'degraded',
        description: 'Reserve breach alerting is not configured',
      });
    });
  });
});
