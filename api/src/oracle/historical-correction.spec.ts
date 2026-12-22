import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { OracleService } from './oracle.service';
import { ContractService } from '../stellar/contract.service';
import { StellarService } from '../stellar/stellar.service';
import { NonceService } from '../common/services/nonce.service';
import { RedisService } from '../common/services/redis.service';
import { SigningKeyProvider } from '../common/services/signing-key.provider';
import { ConfigService } from '../config/config.service';
import { AuditService } from '../audit/audit.service';
import { EventLedgerService } from '../ledger/event-ledger.service';
import { IpfsService } from '../projects/ipfs.service';
import { ReportStatus } from './interfaces/oracle.interface';
import { Keypair, scValToNative } from '@stellar/stellar-sdk';

describe('Historical Oracle Correction Workflow with Compensating Audit Events (#461)', () => {
  const validAdminKeypair = Keypair.random();
  let service: OracleService;
  let auditService: any;
  let ledgerService: any;
  let contractService: any;
  let redisStore: Map<string, string>;

  const mockReport = {
    id: 10,
    projectId: 'PRJ-PEATLAND-02',
    periodStart: 1700000000,
    periodEnd: 1702592000,
    carbonSequestered: '5000000',
    methodology: 'VERRA-VCS',
    ipfsHash: 'QmOriginalEvidenceHash111111111111111111111111',
    providerAddress: 'GPROVIDER1111111111111111111111111111111111111111111111',
    status: ReportStatus.Verified,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  beforeEach(async () => {
    redisStore = new Map();

    auditService = {
      record: jest.fn().mockResolvedValue({
        kind: 'recorded',
        rejectReason: '',
        record: {
          sequence: 14,
          entityType: 'oracle-report',
          entityId: '10',
          action: 'oracle.historical_correction',
        },
      }),
    };

    ledgerService = {
      appendSafe: jest.fn().mockResolvedValue({
        sequence: 42,
        type: 'oracle.override',
        category: 'privileged',
      }),
    };

    contractService = {
      simulateCall: jest.fn(),
      invokeContractMethod: jest.fn().mockResolvedValue({
        result: {},
        transactionHash: 'tx-trueup-hash-1',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OracleService,
        { provide: AuditService, useValue: auditService },
        { provide: EventLedgerService, useValue: ledgerService },
        { provide: ContractService, useValue: contractService },
        {
          provide: IpfsService,
          useValue: {
            uploadFile: jest.fn(),
            getContent: jest.fn(),
          },
        },
        {
          provide: StellarService,
          useValue: {
            getKeypairFromSecret: jest.fn().mockReturnValue(validAdminKeypair),
          },
        },
        {
          provide: NonceService,
          useValue: {
            next: jest.fn().mockResolvedValue(1),
          },
        },
        {
          provide: RedisService,
          useValue: {
            get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
            set: jest.fn(async (key: string, val: string) => {
              redisStore.set(key, val);
            }),
            setEx: jest.fn(async (key: string, ttl: number, val: string) => {
              redisStore.set(key, val);
            }),
            del: jest.fn(async (key: string) => {
              redisStore.delete(key);
            }),
            acquireLockOrThrow: jest.fn(async (key: string, token: string) => {
              if (redisStore.has(key)) return false;
              redisStore.set(key, token);
              return true;
            }),
            releaseLockOrThrow: jest.fn(async (key: string, token: string) => {
              if (redisStore.get(key) === token) redisStore.delete(key);
            }),
          },
        },
        {
          provide: SigningKeyProvider,
          useValue: {
            adminSecret: () => validAdminKeypair.secret(),
          },
        },
        {
          provide: ConfigService,
          useValue: {
            getOracleConsumerAddress: () => 'CORACLECONSUMER',
            getCouponEngineAddress: () => 'CCOUPONENGINE',
          },
        },
      ],
    }).compile();

    service = module.get<OracleService>(OracleService);
    jest.spyOn(service, 'getReport').mockResolvedValue(mockReport as any);
  });

  it('normal path: successfully submits historical correction and emits compensating audit + ledger events', async () => {
    const dto = {
      reportId: 10,
      projectId: 'PRJ-PEATLAND-02',
      correctedCarbonSequestered: '5500000',
      correctionEvidenceHash: 'QmCorrectedEvidenceHash11111111111111111111111',
      reason: 'Post-audit drone imagery recalibration delta +500k',
      trueUpTargets: [{ bondId: 3, periodIndex: 2, shareBps: 10_000 }],
    };

    const res = await service.submitHistoricalCorrection(dto, 'GACTOR11111111111111111111111111111111111111111111111111');

    expect(res.success).toBe(true);
    expect(res.correction.reportId).toBe(10);
    expect(res.correction.carbonDelta).toBe('500000');
    expect(res.correction.auditSequence).toBe(14);
    expect(res.correction.ledgerSequence).toBe(42);
    expect(res.correction.trueUpSubmitted).toBe(true);
    expect(res.reconciled).toBe(true);
    expect(res.correction.status).toBe('COMPLETED');
    // #607: the true-up goes to the requested bond/period, not a hard-coded bond 1.
    expect(res.correction.bondAdjustments).toEqual([{ bondId: 3, periodIndex: 2, trueUpAmount: '500000' }]);

    expect(auditService.record).toHaveBeenCalledWith(
      expect.objectContaining({
        entityType: 'oracle-report',
        entityId: '10',
        action: 'oracle.historical_correction',
        before: expect.objectContaining({ carbonSequestered: '5000000' }),
        after: expect.objectContaining({
          carbonSequestered: '5500000',
          carbonDelta: '500000',
        }),
      }),
    );

    expect(ledgerService.appendSafe).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'oracle.override',
        subjectType: 'oracle-report',
        subjectId: '10',
        payload: expect.objectContaining({
          carbonDelta: '500000',
          reason: 'Post-audit drone imagery recalibration delta +500k',
        }),
      }),
    );

    const history = await service.getHistoricalCorrections(10);
    expect(history).toHaveLength(1);
    expect(history[0].carbonDelta).toBe('500000');
  });

  it('idempotency path: retrying with same idempotencyKey returns cached response without duplicate events', async () => {
    const dto = {
      reportId: 10,
      projectId: 'PRJ-PEATLAND-02',
      correctedCarbonSequestered: '4800000',
      correctionEvidenceHash: 'QmCorrectedEvidenceHash22222222222222222222222',
      reason: 'Sensor degradation correction',
      idempotencyKey: 'idem-key-correction-1',
    };

    const first = await service.submitHistoricalCorrection(dto, 'GACTOR1');
    const second = await service.submitHistoricalCorrection(dto, 'GACTOR1');

    expect(first.correction.correctionId).toBe(second.correction.correctionId);
    expect(auditService.record).toHaveBeenCalledTimes(1);
    expect(ledgerService.appendSafe).toHaveBeenCalledTimes(1);
  });

  it('failure path: rejects correction with zero delta (no change)', async () => {
    const dto = {
      reportId: 10,
      projectId: 'PRJ-PEATLAND-02',
      correctedCarbonSequestered: '5000000',
      correctionEvidenceHash: 'QmCorrectedEvidenceHash33333333333333333333333',
      reason: 'No change attempt',
    };

    await expect(service.submitHistoricalCorrection(dto, 'GACTOR1')).rejects.toThrow(BadRequestException);
  });

  it('failure path: rejects when mandatory reason is missing or empty', async () => {
    const dto = {
      reportId: 10,
      projectId: 'PRJ-PEATLAND-02',
      correctedCarbonSequestered: '6000000',
      correctionEvidenceHash: 'QmCorrectedEvidenceHash44444444444444444444444',
      reason: '',
    };

    await expect(service.submitHistoricalCorrection(dto, 'GACTOR1')).rejects.toThrow(BadRequestException);
  });

  // ── #607: retryable, reversible correction workflow ─────────────────────
  describe('#607 correction workflow', () => {
    const ACTOR = 'GACTOR1';
    const baseDto = (overrides: Record<string, any> = {}) => ({
      reportId: 10,
      projectId: 'PRJ-PEATLAND-02',
      correctedCarbonSequestered: '5500000',
      correctionEvidenceHash: 'QmCorrectedEvidenceHash55555555555555555555555',
      reason: 'Recalibrated against verified drone survey',
      ...overrides,
    });
    const auditActions = () => auditService.record.mock.calls.map((c: any[]) => c[0].action);
    const trueUpCalls = () =>
      contractService.invokeContractMethod.mock.calls.filter((c: any[]) => c[1] === 'submit_true_up_adjustment');

    it('chains a second correction from the effective value instead of the original (no double count)', async () => {
      await service.submitHistoricalCorrection(baseDto({ trueUpTargets: [{ bondId: 1, periodIndex: 0, shareBps: 10_000 }] }), ACTOR);
      const second = await service.submitHistoricalCorrection(
        baseDto({ correctedCarbonSequestered: '5200000', trueUpTargets: [{ bondId: 1, periodIndex: 0, shareBps: 10_000 }] }),
        ACTOR,
      );
      expect(second.correction.originalCarbonSequestered).toBe('5500000');
      expect(second.correction.carbonDelta).toBe('-300000');
      // Amounts actually posted to submit_true_up_adjustment (arg 3 is the i128 delta).
      expect(trueUpCalls().map((c: any[]) => scValToNative(c[3][3]))).toEqual([500000n, -300000n]);
      const history = await service.getHistoricalCorrections(10);
      expect(history.flatMap((r) => r.legs!.map((l) => l.amount))).toEqual(['500000', '-300000']);
    });

    it('splits the delta exactly across weighted targets', async () => {
      const res = await service.submitHistoricalCorrection(
        baseDto({
          correctedCarbonSequestered: '5000001',
          trueUpTargets: [
            { bondId: 1, periodIndex: 0, shareBps: 3_333 },
            { bondId: 2, periodIndex: 0, shareBps: 3_333 },
            { bondId: 3, periodIndex: 1, shareBps: 3_334 },
          ],
        }),
        ACTOR,
      );
      // delta = 1: only one leg is non-zero, and the legs still sum to the delta.
      expect(res.correction.legs!.map((l) => l.amount)).toEqual(['1']);
    });

    it('records PENDING_TARGETS without posting on-chain when no targets are given', async () => {
      const res = await service.submitHistoricalCorrection(baseDto(), ACTOR);
      expect(res.correction.status).toBe('PENDING_TARGETS');
      expect(res.reconciled).toBe(false);
      expect(res.correction.trueUpSubmitted).toBe(false);
      expect(trueUpCalls()).toHaveLength(0);

      const retried = await service.retryCorrectionTrueUp(10, res.correction.correctionId, ACTOR, [
        { bondId: 4, periodIndex: 1, shareBps: 10_000 },
      ]);
      expect(retried.correction.status).toBe('COMPLETED');
      expect(retried.correction.bondAdjustments).toEqual([{ bondId: 4, periodIndex: 1, trueUpAmount: '500000' }]);
    });

    it('does not post on-chain when compensateBonds is false', async () => {
      const res = await service.submitHistoricalCorrection(
        baseDto({ compensateBonds: false, trueUpTargets: [{ bondId: 1, periodIndex: 0, shareBps: 10_000 }] }),
        ACTOR,
      );
      expect(res.correction.status).toBe('COMPLETED');
      expect(trueUpCalls()).toHaveLength(0);
    });

    it('failure + retry path: a failed leg emits a compensating audit event and is retried alone', async () => {
      contractService.invokeContractMethod
        .mockResolvedValueOnce({ transactionHash: 'tx-ok-1' })
        .mockRejectedValueOnce(new Error('503 Service Unavailable'));
      const res = await service.submitHistoricalCorrection(
        baseDto({
          trueUpTargets: [
            { bondId: 1, periodIndex: 0, shareBps: 6_000 },
            { bondId: 2, periodIndex: 0, shareBps: 4_000 },
          ],
        }),
        ACTOR,
      );
      expect(res.reconciled).toBe(false);
      expect(res.correction.status).toBe('TRUE_UP_PENDING');
      expect(res.correction.legs!.map((l) => l.status)).toEqual(['APPLIED', 'FAILED']);
      expect(auditActions()).toContain('oracle.correction_true_up_failed');
      const failedAudit = auditService.record.mock.calls.find((c: any[]) => c[0].action === 'oracle.correction_true_up_failed')[0];
      expect(failedAudit.after.outstandingAmount).toBe('200000');

      contractService.invokeContractMethod.mockClear();
      const retried = await service.retryCorrectionTrueUp(10, res.correction.correctionId, ACTOR);
      expect(trueUpCalls()).toHaveLength(1); // only the failed leg
      expect(retried.reconciled).toBe(true);
      expect(retried.correction.legs!.map((l) => l.attempts)).toEqual([1, 2]);

      const again = await service.retryCorrectionTrueUp(10, res.correction.correctionId, ACTOR);
      expect(again.replayed).toBe(true);
      expect(trueUpCalls()).toHaveLength(1);
    });

    it('stops retrying once a leg exhausts its attempts', async () => {
      contractService.invokeContractMethod.mockRejectedValue(new Error('network timeout'));
      const res = await service.submitHistoricalCorrection(
        baseDto({ trueUpTargets: [{ bondId: 1, periodIndex: 0, shareBps: 10_000 }] }),
        ACTOR,
      );
      for (let i = 0; i < 4; i++) await service.retryCorrectionTrueUp(10, res.correction.correctionId, ACTOR);
      await expect(service.retryCorrectionTrueUp(10, res.correction.correctionId, ACTOR)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'ATTEMPTS_EXHAUSTED' }),
      });
    });

    it('reverses the latest correction: negates applied legs, cancels unapplied ones, restores the value', async () => {
      contractService.invokeContractMethod
        .mockResolvedValueOnce({ transactionHash: 'tx-ok-1' })
        .mockRejectedValueOnce(new Error('503'));
      const res = await service.submitHistoricalCorrection(
        baseDto({
          trueUpTargets: [
            { bondId: 1, periodIndex: 0, shareBps: 5_000 },
            { bondId: 2, periodIndex: 0, shareBps: 5_000 },
          ],
        }),
        ACTOR,
      );
      const reversal = await service.reverseCorrection(10, res.correction.correctionId, ACTOR, 'Survey vendor retracted the imagery');
      expect(reversal.correction).toMatchObject({
        kind: 'REVERSAL',
        reverses: res.correction.correctionId,
        originalCarbonSequestered: '5500000',
        correctedCarbonSequestered: '5000000',
        carbonDelta: '-500000',
        status: 'COMPLETED',
      });
      expect(reversal.correction.legs!.map((l) => [l.bondId, l.amount])).toEqual([[1, '-250000']]);
      expect(auditActions()).toContain('oracle.correction_reversed');

      const [original] = await service.getHistoricalCorrections(10);
      expect(original.status).toBe('REVERSED');
      expect(original.legs!.map((l) => l.status)).toEqual(['APPLIED', 'CANCELLED']);

      // The effective value is back to the report value: the next correction chains from it.
      const next = await service.submitHistoricalCorrection(baseDto({ correctedCarbonSequestered: '5100000' }), ACTOR);
      expect(next.correction.originalCarbonSequestered).toBe('5000000');
    });

    it('refuses to reverse twice, to reverse a reversal, or to reverse a non-latest correction', async () => {
      const first = await service.submitHistoricalCorrection(baseDto(), ACTOR);
      const second = await service.submitHistoricalCorrection(baseDto({ correctedCarbonSequestered: '5600000' }), ACTOR);
      await expect(service.reverseCorrection(10, first.correction.correctionId, ACTOR, 'not the latest one')).rejects.toThrow(
        ConflictException,
      );
      const rev = await service.reverseCorrection(10, second.correction.correctionId, ACTOR, 'reverse the second');
      await expect(service.reverseCorrection(10, second.correction.correctionId, ACTOR, 'reverse it again')).rejects.toThrow(
        ConflictException,
      );
      await expect(service.reverseCorrection(10, rev.correction.correctionId, ACTOR, 'reverse the reversal')).rejects.toThrow(
        ConflictException,
      );
      await expect(service.retryCorrectionTrueUp(10, second.correction.correctionId, ACTOR)).rejects.toThrow(ConflictException);
    });

    it('rejects reusing an idempotency key for a different correction', async () => {
      await service.submitHistoricalCorrection(baseDto({ idempotencyKey: 'k-1' }), ACTOR);
      await expect(
        service.submitHistoricalCorrection(baseDto({ idempotencyKey: 'k-1', correctedCarbonSequestered: '9' }), ACTOR),
      ).rejects.toThrow(ConflictException);
    });

    it('rejects concurrent work on the same report with CORRECTION_IN_PROGRESS', async () => {
      redisStore.set('oracle:report:10:corrections:lock', 'someone-else');
      await expect(service.submitHistoricalCorrection(baseDto(), ACTOR)).rejects.toMatchObject({
        response: expect.objectContaining({ code: 'CORRECTION_IN_PROGRESS' }),
      });
    });

    it.each([
      ['shares not summing to 10000', [{ bondId: 1, periodIndex: 0, shareBps: 5_000 }]],
      ['duplicate target', [{ bondId: 1, periodIndex: 0, shareBps: 5_000 }, { bondId: 1, periodIndex: 0, shareBps: 5_000 }]],
      ['non-positive bond', [{ bondId: 0, periodIndex: 0, shareBps: 10_000 }]],
    ])('rejects invalid targets: %s', async (_label, targets) => {
      await expect(service.submitHistoricalCorrection(baseDto({ trueUpTargets: targets }), ACTOR)).rejects.toThrow(
        BadRequestException,
      );
    });

    it('authorization path: refuses work without an authenticated actor', async () => {
      await expect(service.submitHistoricalCorrection(baseDto(), '')).rejects.toThrow(ForbiddenException);
      await expect(service.retryCorrectionTrueUp(10, 'x', undefined as any)).rejects.toThrow(ForbiddenException);
      await expect(service.reverseCorrection(10, 'x', '', 'some long reason')).rejects.toThrow(ForbiddenException);
    });

    it('returns 404 for an unknown correction', async () => {
      await expect(service.retryCorrectionTrueUp(10, 'corr-missing', ACTOR)).rejects.toThrow(NotFoundException);
    });
  });
});
