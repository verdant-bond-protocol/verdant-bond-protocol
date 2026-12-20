import {
  BadRequestException,
  ForbiddenException,
  GatewayTimeoutException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { Role } from '../auth/rbac';
import { NonceService } from '../common/services/nonce.service';
import { RedisService } from '../common/services/redis.service';
import { SigningKeyProvider } from '../common/services/signing-key.provider';
import { ComplianceSnapshotService } from '../compliance/services/compliance-snapshot.service';
import { ConfigService } from '../config/config.service';
import { ReportStatus } from '../oracle/interfaces/oracle.interface';
import { OracleService } from '../oracle/oracle.service';
import { ContractService } from '../stellar/contract.service';
import { StellarService } from '../stellar/stellar.service';
import { BondsService } from './bonds.service';
import {
  DEFAULT_HOLDER_DISTRIBUTION_BUDGET,
  DistributionBudgetExceededException,
  HARD_PROTOCOL_BUDGET_CAPS,
  HolderDistributionBudgetService,
} from './holder-distribution-budget.service';
import { HolderIndexService } from './holder-index.service';

describe('HolderDistributionBudgetService (#777)', () => {
  const maintainer = { actorId: 'GMAINTAINER1', role: Role.MAINTAINER };
  const admin = { actorId: 'GADMIN1', role: 'admin' };
  const investor = { actorId: 'GINVESTOR1', role: Role.INVESTOR };
  const issuer = { actorId: 'GISSUER1', role: Role.ISSUER };
  const settlementManager = { actorId: 'GSETTLE1', role: Role.SETTLEMENT_MANAGER };

  describe('Normal execution paths', () => {
    it('executes a multi-batch holder distribution within performance budgets and records telemetry', async () => {
      let clockMs = 1_000;
      const budgetService = new HolderDistributionBudgetService({
        nowMs: () => clockMs,
        heapUsedBytes: () => 20 * 1024 * 1024,
        sleepMs: async () => undefined,
      });

      const paidRanges: Array<{ offset: number; limit: number }> = [];
      const result = await budgetService.executeDistributionRun({
        bondId: 1,
        periodIndex: 0,
        reportId: 10,
        totalHolders: 120,
        executeBatch: async (offset, limit) => {
          clockMs += 40;
          paidRanges.push({ offset, limit });
          return {
            cursor: offset + limit,
            totalCredits: String((offset + limit) * 10),
            txHash: `tx-${offset}`,
          };
        },
        extractCursor: (r) => r.cursor,
        extractTotalCredits: (r) => r.totalCredits,
        extractTxHash: (r) => r.txHash,
      });

      expect(result.bondId).toBe(1);
      expect(result.periodIndex).toBe(0);
      expect(result.holderCount).toBe(120);
      expect(result.totalCredits).toBe('1200');
      expect(result.batchesExecuted).toBe(3);
      expect(result.totalRetries).toBe(0);
      expect(result.resumedFromCursor).toBe(0);
      expect(paidRanges).toEqual([
        { offset: 0, limit: 50 },
        { offset: 50, limit: 50 },
        { offset: 100, limit: 20 },
      ]);

      const state = budgetService.getRunState(1, 0);
      expect(state?.status).toBe('completed');
      expect(state?.committedCursor).toBe(120);
      expect(state?.batchMetrics).toHaveLength(3);
    });

    it('handles zero holders cleanly without submitting batches', async () => {
      const budgetService = new HolderDistributionBudgetService({
        sleepMs: async () => undefined,
      });
      const executeBatch = jest.fn();

      const result = await budgetService.executeDistributionRun({
        bondId: 2,
        periodIndex: 0,
        reportId: 5,
        totalHolders: 0,
        executeBatch,
        extractCursor: () => 0,
        extractTotalCredits: () => '0',
        extractTxHash: () => '',
      });

      expect(executeBatch).not.toHaveBeenCalled();
      expect(result.holderCount).toBe(0);
      expect(result.batchesExecuted).toBe(0);
    });
  });

  describe('Failure and budget breach paths', () => {
    it('fails pre-flight when totalHolders exceeds maxHoldersPerRun without mutating state', async () => {
      const budgetService = new HolderDistributionBudgetService({
        sleepMs: async () => undefined,
      });
      budgetService.overrideBudget(maintainer, 1, { maxHoldersPerRun: 100 });
      const executeBatch = jest.fn();

      await expect(
        budgetService.executeDistributionRun({
          bondId: 1,
          periodIndex: 0,
          reportId: 7,
          totalHolders: 101,
          executeBatch,
          extractCursor: () => 0,
          extractTotalCredits: () => '0',
          extractTxHash: () => '',
        }),
      ).rejects.toThrow(DistributionBudgetExceededException);

      expect(executeBatch).not.toHaveBeenCalled();
    });

    it('fails pre-flight when estimated batch count exceeds maxBatchesPerRun', async () => {
      const budgetService = new HolderDistributionBudgetService({
        sleepMs: async () => undefined,
      });
      budgetService.overrideBudget(maintainer, 1, {
        maxHoldersPerBatch: 10,
        maxBatchesPerRun: 2,
      });
      const executeBatch = jest.fn();

      await expect(
        budgetService.executeDistributionRun({
          bondId: 1,
          periodIndex: 0,
          reportId: 7,
          totalHolders: 25,
          executeBatch,
          extractCursor: () => 0,
          extractTotalCredits: () => '0',
          extractTxHash: () => '',
        }),
      ).rejects.toMatchObject({
        code: 'DISTRIBUTION_PERFORMANCE_BUDGET_EXCEEDED',
        committedCursor: 0,
        remainingHolders: 25,
        recoverable: true,
      });

      expect(executeBatch).not.toHaveBeenCalled();
    });

    it('halts mid-run when maxBatchDurationMs is breached and preserves committedCursor', async () => {
      let clockMs = 0;
      const budgetService = new HolderDistributionBudgetService({
        nowMs: () => clockMs,
        heapUsedBytes: () => 10 * 1024 * 1024,
        sleepMs: async () => undefined,
      });
      budgetService.overrideBudget(admin, 1, {
        maxHoldersPerBatch: 25,
        maxBatchDurationMs: 200,
        maxTotalDurationMs: 5_000,
      });

      const executedOffsets: number[] = [];
      let caught: unknown;
      try {
        await budgetService.executeDistributionRun({
          bondId: 1,
          periodIndex: 1,
          reportId: 9,
          totalHolders: 75,
          executeBatch: async (offset, limit) => {
            executedOffsets.push(offset);
            // First batch is fast (50ms); second batch breaches 200ms ceiling (350ms)
            clockMs += offset === 0 ? 50 : 350;
            return {
              cursor: offset + limit,
              totalCredits: String((offset + limit) * 10),
              txHash: `tx-${offset}`,
            };
          },
          extractCursor: (r) => r.cursor,
          extractTotalCredits: (r) => r.totalCredits,
          extractTxHash: (r) => r.txHash,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(DistributionBudgetExceededException);
      const breach = caught as DistributionBudgetExceededException;
      expect(breach.committedCursor).toBe(50);
      expect(breach.remainingHolders).toBe(25);
      expect(breach.violations[0].metric).toBe('maxBatchDurationMs');
      // Third batch (offset=50) must NOT have been executed
      expect(executedOffsets).toEqual([0, 25]);

      const state = budgetService.getRunState(1, 1);
      expect(state?.status).toBe('budget_breached');
      expect(state?.committedCursor).toBe(50);
    });

    it('halts mid-run when maxHeapDeltaBytes is exceeded', async () => {
      let heapBytes = 10 * 1024 * 1024;
      const budgetService = new HolderDistributionBudgetService({
        nowMs: () => 100,
        heapUsedBytes: () => heapBytes,
        sleepMs: async () => undefined,
      });
      budgetService.overrideBudget(maintainer, 1, {
        maxHoldersPerBatch: 20,
        maxHeapDeltaBytes: 5 * 1024 * 1024, // 5 MB
      });

      await expect(
        budgetService.executeDistributionRun({
          bondId: 1,
          periodIndex: 2,
          reportId: 11,
          totalHolders: 40,
          executeBatch: async (offset, limit) => {
            heapBytes += 8 * 1024 * 1024; // 8 MB spike exceeds 5 MB budget
            return { cursor: offset + limit, totalCredits: '200', txHash: 'tx-0' };
          },
          extractCursor: (r) => r.cursor,
          extractTotalCredits: (r) => r.totalCredits,
          extractTxHash: (r) => r.txHash,
        }),
      ).rejects.toMatchObject({
        committedCursor: 20,
        remainingHolders: 20,
        violations: [expect.objectContaining({ metric: 'maxHeapDeltaBytes' })],
      });
    });

    it('does not retry non-retryable BadRequestException errors', async () => {
      const budgetService = new HolderDistributionBudgetService({
        sleepMs: async () => undefined,
      });
      const execute = jest.fn().mockRejectedValue(new BadRequestException('Report is Challenged'));

      await expect(
        budgetService.executeBatchWithBudget({
          bondId: 1,
          periodIndex: 0,
          offset: 0,
          limit: 10,
          totalHolders: 10,
          execute,
        }),
      ).rejects.toThrow(BadRequestException);

      expect(execute).toHaveBeenCalledTimes(1);
    });
  });

  describe('Retry, resume, and financial invariant paths', () => {
    it('retries transient RPC failures within maxRetriesPerBatch and succeeds without duplicate payouts', async () => {
      const sleeps: number[] = [];
      let clockMs = 0;
      const budgetService = new HolderDistributionBudgetService({
        nowMs: () => clockMs,
        heapUsedBytes: () => 10 * 1024 * 1024,
        sleepMs: async (ms) => {
          sleeps.push(ms);
          clockMs += ms;
        },
      });

      let attempts = 0;
      const { result, metrics } = await budgetService.executeBatchWithBudget({
        bondId: 1,
        periodIndex: 0,
        offset: 0,
        limit: 25,
        totalHolders: 25,
        execute: async () => {
          attempts += 1;
          clockMs += 10;
          if (attempts < 3) {
            throw new GatewayTimeoutException('Soroban RPC timed out');
          }
          return { txHash: 'tx-recovered', cursor: 25 };
        },
        extractTxHash: (r) => r.txHash,
      });

      expect(result.txHash).toBe('tx-recovered');
      expect(metrics.attempts).toBe(3);
      expect(sleeps).toEqual([25, 50]); // exponential backoff: 25ms, 50ms
    });

    it('fails cleanly when transient failures exhaust maxRetriesPerBatch', async () => {
      const budgetService = new HolderDistributionBudgetService({
        sleepMs: async () => undefined,
      });
      budgetService.overrideBudget(maintainer, 1, { maxRetriesPerBatch: 1 });

      const execute = jest
        .fn()
        .mockRejectedValue(new ServiceUnavailableException('RPC unavailable'));

      await expect(
        budgetService.executeBatchWithBudget({
          bondId: 1,
          periodIndex: 0,
          offset: 0,
          limit: 10,
          totalHolders: 10,
          execute,
        }),
      ).rejects.toThrow(ServiceUnavailableException);

      expect(execute).toHaveBeenCalledTimes(2); // 1 initial + 1 retry
    });

    it('resumes a budget-breached run from committedCursor so every holder is paid exactly once', async () => {
      let clockMs = 0;
      const budgetService = new HolderDistributionBudgetService({
        nowMs: () => clockMs,
        heapUsedBytes: () => 10 * 1024 * 1024,
        sleepMs: async () => undefined,
      });
      budgetService.overrideBudget(maintainer, 1, {
        maxHoldersPerBatch: 30,
        maxBatchDurationMs: 100,
        maxTotalDurationMs: 2_000,
      });

      const paidHolderIndices = new Set<number>();
      let duplicatePayDetected = false;
      let slowOnce = true;

      const runBatch = async (offset: number, limit: number) => {
        for (let i = offset; i < offset + limit; i++) {
          if (paidHolderIndices.has(i)) duplicatePayDetected = true;
          paidHolderIndices.add(i);
        }
        if (offset === 30 && slowOnce) {
          slowOnce = false;
          clockMs += 250; // triggers maxBatchDurationMs breach after committing [30..59]
        } else {
          clockMs += 20;
        }
        return {
          cursor: offset + limit,
          totalCredits: String(paidHolderIndices.size * 100),
          txHash: `tx-${offset}`,
        };
      };

      // Attempt 1: commits [0..29] and [30..59], then halts on latency breach
      await expect(
        budgetService.executeDistributionRun({
          bondId: 1,
          periodIndex: 3,
          reportId: 42,
          totalHolders: 90,
          executeBatch: runBatch,
          extractCursor: (r) => r.cursor,
          extractTotalCredits: (r) => r.totalCredits,
          extractTxHash: (r) => r.txHash,
        }),
      ).rejects.toThrow(DistributionBudgetExceededException);

      expect(budgetService.getRunState(1, 3)?.committedCursor).toBe(60);

      // Attempt 2 (recovery retry): resumes directly at offset=60, paying [60..89]
      const resumed = await budgetService.executeDistributionRun({
        bondId: 1,
        periodIndex: 3,
        reportId: 42,
        totalHolders: 90,
        executeBatch: runBatch,
        extractCursor: (r) => r.cursor,
        extractTotalCredits: (r) => r.totalCredits,
        extractTxHash: (r) => r.txHash,
      });

      expect(resumed.resumedFromCursor).toBe(60);
      expect(resumed.batchesExecuted).toBe(1);
      expect(resumed.holderCount).toBe(90);
      expect(resumed.totalCredits).toBe('9000');
      expect(duplicatePayDetected).toBe(false);
      expect(paidHolderIndices.size).toBe(90);

      // Attempt 3 (idempotent retry after completion): zero additional on-chain batches
      const idempotent = await budgetService.executeDistributionRun({
        bondId: 1,
        periodIndex: 3,
        reportId: 42,
        totalHolders: 90,
        executeBatch: async () => {
          throw new Error('Should not invoke contract again for completed run');
        },
        extractCursor: () => 90,
        extractTotalCredits: () => '9000',
        extractTxHash: () => '',
      });
      expect(idempotent.batchesExecuted).toBe(0);
      expect(idempotent.totalCredits).toBe('9000');
    });
  });

  describe('Authorization and rollback paths', () => {
    it('rejects unauthorized roles on override, reset, and clearRunState', () => {
      const budgetService = new HolderDistributionBudgetService();

      for (const unauthorized of [investor, issuer, settlementManager, undefined]) {
        expect(() =>
          budgetService.overrideBudget(unauthorized, 1, { maxBatchDurationMs: 2_000 }),
        ).toThrow(ForbiddenException);
        expect(() => budgetService.resetBudgetOverride(unauthorized, 1)).toThrow(
          ForbiddenException,
        );
        expect(() => budgetService.clearRunState(unauthorized, 1, 0)).toThrow(ForbiddenException);
      }
    });

    it('allows maintainer/admin override, validates hard protocol safety caps, and rolls back cleanly', () => {
      const budgetService = new HolderDistributionBudgetService();

      // Rejects values exceeding hard protocol safety caps
      expect(() =>
        budgetService.overrideBudget(maintainer, 1, {
          maxHoldersPerBatch: HARD_PROTOCOL_BUDGET_CAPS.maxHoldersPerBatch + 1,
        }),
      ).toThrow(BadRequestException);

      // Rejects non-positive bounds or inverted batch/total durations
      expect(() =>
        budgetService.overrideBudget(maintainer, 1, { maxHoldersPerBatch: 0 }),
      ).toThrow(BadRequestException);
      expect(() =>
        budgetService.overrideBudget(maintainer, 1, {
          maxBatchDurationMs: 10_000,
          maxTotalDurationMs: 5_000,
        }),
      ).toThrow(BadRequestException);

      // Valid override succeeds and is audited
      const updated = budgetService.overrideBudget(
        maintainer,
        1,
        { maxHoldersPerBatch: 75, maxBatchDurationMs: 2_500 },
        'High-holder quarterly payout window',
      );
      expect(updated.maxHoldersPerBatch).toBe(75);
      expect(updated.maxBatchDurationMs).toBe(2_500);
      expect(budgetService.getBudgetSnapshot(1).isOverridden).toBe(true);

      // Rollback restores defaults idempotently
      const rolledBack = budgetService.resetBudgetOverride(admin, 1, 'Post-payout rollback');
      expect(rolledBack).toEqual(DEFAULT_HOLDER_DISTRIBUTION_BUDGET);
      expect(budgetService.getBudgetSnapshot(1).isOverridden).toBe(false);
      expect(budgetService.getAuditLog()).toHaveLength(2);
    });
  });

  describe('BondsService integration preserving existing contracts', () => {
    let bondsService: BondsService;
    let budgetService: HolderDistributionBudgetService;
    let contractService: { invokeContractMethod: jest.Mock; simulateCall: jest.Mock };
    let holderIndexService: { getHoldersForCoupon: jest.Mock };
    const validAdminKeypair = Keypair.random();

    beforeEach(async () => {
      budgetService = new HolderDistributionBudgetService({
        sleepMs: async () => undefined,
      });

      const mockBatchResultScVal = xdr.ScVal.scvVec([
        nativeToScVal(0, { type: 'u32' }),
        nativeToScVal(0, { type: 'u32' }),
        nativeToScVal(BigInt(500), { type: 'i128' }),
        nativeToScVal(50, { type: 'u32' }),
      ]);

      contractService = {
        simulateCall: jest.fn(),
        invokeContractMethod: jest.fn().mockResolvedValue({
          result: mockBatchResultScVal,
          transactionHash: 'tx-integrated-1',
        }),
      };

      holderIndexService = {
        getHoldersForCoupon: jest.fn(),
      };

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          BondsService,
          { provide: HolderDistributionBudgetService, useValue: budgetService },
          { provide: ContractService, useValue: contractService },
          { provide: HolderIndexService, useValue: holderIndexService },
          {
            provide: OracleService,
            useValue: {
              getReport: jest.fn().mockResolvedValue({
                id: 7,
                status: ReportStatus.Verified,
              }),
            },
          },
          {
            provide: StellarService,
            useValue: {
              getKeypairFromSecret: jest.fn().mockReturnValue(validAdminKeypair),
            },
          },
          { provide: NonceService, useValue: { next: jest.fn().mockResolvedValue(1) } },
          {
            provide: RedisService,
            useValue: {
              get: jest.fn().mockResolvedValue(null),
              set: jest.fn().mockResolvedValue('OK'),
              del: jest.fn().mockResolvedValue(1),
            },
          },
          {
            provide: SigningKeyProvider,
            useValue: { adminSecret: () => validAdminKeypair.secret() },
          },
          {
            provide: ConfigService,
            useValue: {
              getCouponEngineAddress: () =>
                'CC67TYNGECOUPONENGINEADDRESS1111111111111111111111111111',
              getBondIssuerAddress: () =>
                'CC67TYNGEBONDISSUERADDRESS1111111111111111111111111111',
            },
          },
          {
            provide: ComplianceSnapshotService,
            useValue: { capture: jest.fn().mockResolvedValue({}) },
          },
        ],
      }).compile();

      bondsService = module.get<BondsService>(BondsService);
    });

    it('preserves CouponDistributionResponse contract while retrying transient RPC failures', async () => {
      const holders = Array.from({ length: 120 }, () => Keypair.random().publicKey());
      holderIndexService.getHoldersForCoupon.mockResolvedValue(holders);

      let callCount = 0;
      const mockBatchResultScVal = xdr.ScVal.scvVec([
        nativeToScVal(0, { type: 'u32' }),
        nativeToScVal(0, { type: 'u32' }),
        nativeToScVal(BigInt(1200), { type: 'i128' }),
        nativeToScVal(50, { type: 'u32' }),
      ]);
      contractService.invokeContractMethod.mockImplementation(async () => {
        callCount += 1;
        if (callCount === 2) {
          throw new GatewayTimeoutException('Transient RPC timeout on batch 2');
        }
        return { result: mockBatchResultScVal, transactionHash: `tx-${callCount}` };
      });

      const response = await bondsService.distributeCoupon(1, { periodIndex: 0, reportId: 7 });

      expect(response).toEqual({
        bondId: 1,
        periodIndex: 0,
        totalCredits: '1200',
        holderCount: 120,
      });
      // 3 batches + 1 retry on batch 2 = 4 total contract calls
      expect(contractService.invokeContractMethod).toHaveBeenCalledTimes(4);
      expect(budgetService.getRunState(1, 0)?.totalRetries).toBe(1);
    });
  });
});
