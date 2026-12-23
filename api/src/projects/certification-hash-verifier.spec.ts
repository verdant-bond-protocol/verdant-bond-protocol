import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { nativeToScVal } from '@stellar/stellar-sdk';
import { CertificationHashVerifierService } from './certification-hash-verifier.service';
import { ProjectsService } from './projects.service';
import { IpfsService } from './ipfs.service';
import { RedisService } from '../common/services/redis.service';
import { EventLedgerService } from '../ledger/event-ledger.service';
import { InMemoryLedgerStore } from '../ledger/ledger.store';
import { ProjectStatusEnum } from './interfaces/project.interface';
import { BondsService } from '../bonds/bonds.service';
import { ContractService } from '../stellar/contract.service';
import { StellarService } from '../stellar/stellar.service';
import { NonceService } from '../common/services/nonce.service';
import { SigningKeyProvider } from '../common/services/signing-key.provider';
import { ConfigService } from '../config/config.service';
import { HolderIndexService } from '../bonds/holder-index.service';
import { CreditTypeEnum } from '../bonds/interfaces/bond.interface';

describe('Project certification hash verification before issuance (#611)', () => {
  const ADMIN = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const PROJECT_HEX = 'a1'.repeat(32);

  let redisStore: Map<string, string>;
  let redis: { get: jest.Mock; set: jest.Mock; setEx: jest.Mock; del: jest.Mock };
  let projectsService: { findOne: jest.Mock; getCertificationHistory: jest.Mock };
  let ipfsService: { getContent: jest.Mock };
  let ledger: EventLedgerService;
  let verifier: CertificationHashVerifierService;

  beforeEach(() => {
    redisStore = new Map();
    redis = {
      get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
      set: jest.fn(async (k: string, v: string) => {
        redisStore.set(k, v);
      }),
      setEx: jest.fn(async (k: string, _ttl: number, v: string) => {
        redisStore.set(k, v);
      }),
      del: jest.fn(async (k: string) => {
        redisStore.delete(k);
      }),
    };
    projectsService = {
      findOne: jest.fn(),
      getCertificationHistory: jest.fn(),
    };
    ipfsService = {
      getContent: jest.fn(),
    };
    ledger = new EventLedgerService(new InMemoryLedgerStore());
    verifier = new CertificationHashVerifierService(
      projectsService as any,
      ipfsService as any,
      redis as any,
      ledger,
    );
  });

  it('normal path: verifies approved project certification hash and records audit receipt', async () => {
    const certDoc = { standard: 'Verra-VCS', vintage: 2026, tonnes: 5000 };
    const expectedHash = verifier.computePayloadHash(certDoc);

    projectsService.findOne.mockResolvedValue({
      id: 1,
      status: ProjectStatusEnum.Approved,
      metadataIpfsHash: 'QmProjectMeta',
    });
    projectsService.getCertificationHistory.mockResolvedValue([
      {
        version: 1,
        cid: 'QmCertV1',
        previousCid: null,
        kind: 'third-party-certification',
        uploadedAt: '2026-01-01T00:00:00.000Z',
        contentHash: expectedHash,
      },
    ]);
    ipfsService.getContent.mockResolvedValue(certDoc);

    const res = await verifier.verifyBeforeIssuance({
      numericProjectId: 1,
      expectedCertificationHash: expectedHash,
      actorAddress: ADMIN,
    });

    expect(res.verified).toBe(true);
    expect(res.computedHash).toBe(expectedHash);
    expect(res.certificationVersion).toBe(1);
    const events = await ledger.query({ subjectType: 'project-certification', subjectId: '1' });
    expect(events.map((e) => e.type)).toEqual(['project.certification.verified']);
  });

  it('failure paths: rejects tampered hash, broken provenance chain, missing certifications, and unapproved projects', async () => {
    const certDoc = { standard: 'Verra-VCS', tonnes: 5000 };
    const realHash = verifier.computePayloadHash(certDoc);
    const wrongHash = verifier.computePayloadHash({ standard: 'Verra-VCS', tonnes: 9999 });

    projectsService.findOne.mockResolvedValue({ id: 2, status: ProjectStatusEnum.Pending });
    await expect(
      verifier.verifyBeforeIssuance({ numericProjectId: 2, expectedCertificationHash: realHash }),
    ).rejects.toThrow(ForbiddenException);

    projectsService.findOne.mockResolvedValue({ id: 2, status: ProjectStatusEnum.Approved });
    projectsService.getCertificationHistory.mockResolvedValue([]);
    await expect(
      verifier.verifyBeforeIssuance({ numericProjectId: 2, expectedCertificationHash: realHash }),
    ).rejects.toThrow(BadRequestException);

    projectsService.getCertificationHistory.mockResolvedValue([
      { version: 1, cid: 'Qm1', previousCid: null, kind: 'document', uploadedAt: '2026-01-01T00:00:00Z' },
      { version: 2, cid: 'Qm2', previousCid: 'QmWrongPrev', kind: 'document', uploadedAt: '2026-01-02T00:00:00Z' },
    ]);
    await expect(
      verifier.verifyBeforeIssuance({ numericProjectId: 2, expectedCertificationHash: realHash }),
    ).rejects.toThrow(ConflictException);

    projectsService.getCertificationHistory.mockResolvedValue([
      { version: 1, cid: 'Qm1', previousCid: null, kind: 'document', uploadedAt: '2026-01-01T00:00:00Z', contentHash: realHash },
    ]);
    ipfsService.getContent.mockResolvedValue({ standard: 'Verra-VCS', tonnes: 9999 });
    await expect(
      verifier.verifyBeforeIssuance({ numericProjectId: 2, expectedCertificationHash: realHash }),
    ).rejects.toThrow(ConflictException);

    ipfsService.getContent.mockResolvedValue(certDoc);
    await expect(
      verifier.verifyBeforeIssuance({ numericProjectId: 2, expectedCertificationHash: wrongHash }),
    ).rejects.toThrow(ConflictException);
  });

  it('retry path: transient IPFS outage fails with 503 without corrupting state, and retry succeeds once recovered', async () => {
    const certDoc = { standard: 'GoldStandard', tonnes: 1200 };
    const hash = verifier.computePayloadHash(certDoc);
    projectsService.findOne.mockResolvedValue({ id: 3, status: ProjectStatusEnum.Approved });
    projectsService.getCertificationHistory.mockResolvedValue([
      { version: 1, cid: 'QmRetry', previousCid: null, kind: 'third-party-certification', uploadedAt: '2026-01-01T00:00:00Z' },
    ]);
    ipfsService.getContent.mockRejectedValueOnce(new Error('gateway timeout'));

    await expect(
      verifier.verifyBeforeIssuance({ numericProjectId: 3, expectedCertificationHash: hash }),
    ).rejects.toThrow(ServiceUnavailableException);

    ipfsService.getContent.mockResolvedValueOnce(certDoc);
    const retried = await verifier.verifyBeforeIssuance({
      numericProjectId: 3,
      expectedCertificationHash: hash,
    });
    expect(retried.verified).toBe(true);
  });

  it('BondsService.create gate: blocks issuance and consumes zero nonces when certification hash mismatches', async () => {
    const certDoc = { standard: 'Verra-VCS', tonnes: 2000 };
    const validHash = verifier.computePayloadHash(certDoc);
    const mismatchedHash = verifier.computePayloadHash({ standard: 'Tampered', tonnes: 1 });

    projectsService.findOne.mockResolvedValue({ id: 10, status: ProjectStatusEnum.Approved });
    projectsService.getCertificationHistory.mockResolvedValue([
      { version: 1, cid: 'QmBondCert', previousCid: null, kind: 'third-party-certification', uploadedAt: '2026-01-01T00:00:00Z', contentHash: validHash },
    ]);
    ipfsService.getContent.mockResolvedValue(certDoc);

    const nonceNext = jest.fn().mockResolvedValue(0);
    const invokeContractMethod = jest.fn();
    const simulateCall = jest.fn();

    const moduleRef = await Test.createTestingModule({
      providers: [
        BondsService,
        { provide: ContractService, useValue: { invokeContractMethod, simulateCall } },
        { provide: StellarService, useValue: { getKeypairFromSecret: () => ({ publicKey: () => ADMIN }) } },
        { provide: NonceService, useValue: { next: nonceNext } },
        { provide: RedisService, useValue: redis },
        { provide: SigningKeyProvider, useValue: { adminSecret: () => 'SADMIN', investorSecret: () => 'SINV' } },
        {
          provide: ConfigService,
          useValue: {
            getBondIssuerAddress: () => 'CBOND',
            getCouponEngineAddress: () => 'CCOUPON',
            getCreditRetirementAddress: () => 'CRET',
          },
        },
        { provide: HolderIndexService, useValue: {} },
        { provide: CertificationHashVerifierService, useValue: verifier },
      ],
    }).compile();

    const bondsService = moduleRef.get(BondsService);

    await expect(
      bondsService.create({
        projectId: PROJECT_HEX,
        faceValue: 1000,
        couponSchedule: [2000000000],
        creditType: CreditTypeEnum.Carbon,
        maturityDate: 2100000000,
        totalSupply: 500,
        numericProjectId: 10,
        expectedCertificationHash: mismatchedHash,
      }),
    ).rejects.toThrow(ConflictException);

    expect(nonceNext).not.toHaveBeenCalled();
    expect(invokeContractMethod).not.toHaveBeenCalled();

    invokeContractMethod.mockResolvedValue({
      result: nativeToScVal(BigInt(1), { type: 'u64' }),
      transactionHash: 'tx-bond-1',
    });
    simulateCall
      .mockResolvedValueOnce({} as any)
      .mockResolvedValueOnce({} as any);
    jest.spyOn(bondsService as any, 'buildBondResponse').mockResolvedValue({ id: 1, projectId: PROJECT_HEX });

    const created = await bondsService.create({
      projectId: PROJECT_HEX,
      faceValue: 1000,
      couponSchedule: [2000000000],
      creditType: CreditTypeEnum.Carbon,
      maturityDate: 2100000000,
      totalSupply: 500,
      numericProjectId: 10,
      expectedCertificationHash: validHash,
    });
    expect(created.id).toBe(1);
    expect(nonceNext).toHaveBeenCalledTimes(1);
    expect(invokeContractMethod).toHaveBeenCalledTimes(1);
  });
});
