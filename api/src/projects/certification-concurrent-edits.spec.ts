import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, ForbiddenException } from '@nestjs/common';
import { ProjectsService } from './projects.service';
import { ContractService } from '../stellar/contract.service';
import { StellarService } from '../stellar/stellar.service';
import { IpfsService } from './ipfs.service';
import { NonceService } from '../common/services/nonce.service';
import { RedisService } from '../common/services/redis.service';
import { SigningKeyProvider } from '../common/services/signing-key.provider';
import { ConfigService } from '../config/config.service';

/**
 * Conflict resolution for concurrent certification edits (#659).
 *
 * The Redis mock yields to the event loop on every call, the way a real
 * network round-trip does, so two un-serialized writers interleave between
 * their read and their write and the later write silently drops the earlier
 * CID. These tests fail against the unserialized implementation.
 */
describe('concurrent project certification edits (#659)', () => {
  const OWNER = 'GOWNER1111111111111111111111111111111111111111111111111';
  const STRANGER = 'GSTRANGER11111111111111111111111111111111111111111111111';
  let service: ProjectsService;
  let store: Map<string, string>;
  let failNextSet: boolean;

  const tick = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(async () => {
    store = new Map();
    failNextSet = false;
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProjectsService,
        { provide: ContractService, useValue: { simulateCall: jest.fn(), invokeContractMethod: jest.fn() } },
        {
          provide: StellarService,
          useValue: {
            getKeypairFromSecret: jest.fn().mockReturnValue({
              publicKey: () => 'GADMIN111111111111111111111111111111111111111111111111',
            }),
          },
        },
        { provide: IpfsService, useValue: { uploadFile: jest.fn(), getContent: jest.fn() } },
        { provide: NonceService, useValue: { next: jest.fn().mockResolvedValue(1) } },
        {
          provide: RedisService,
          useValue: {
            get: jest.fn(async (key: string) => { await tick(); return store.get(key) ?? null; }),
            set: jest.fn(async (key: string, value: string) => {
              await tick();
              if (failNextSet) { failNextSet = false; throw new Error('redis write failed'); }
              store.set(key, value);
              return 'OK';
            }),
            setEx: jest.fn(async (key: string, _ttl: number, value: string) => { await tick(); store.set(key, value); }),
            del: jest.fn(async (key: string) => { store.delete(key); }),
          },
        },
        { provide: SigningKeyProvider, useValue: { adminSecret: () => 'SADMIN' } },
        {
          provide: ConfigService,
          useValue: {
            getProjectRegistryAddress: () => 'C1',
            getCouponEngineAddress: () => 'C2',
            getOracleConsumerAddress: () => 'C3',
          },
        },
      ],
    }).compile();

    service = module.get(ProjectsService);
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 1, ownerAddress: OWNER } as any);
  });

  const cids = async () => (await service.getCertificationHistory(1)).map((v) => v.cid);

  describe('normal path: concurrent appends are merged, never lost', () => {
    it('two simultaneous edits both land, with an unbroken version chain', async () => {
      await Promise.all([
        service.updateProjectCertifications(1, { cids: ['QmA'] }, OWNER),
        service.updateProjectCertifications(1, { cids: ['QmB'] }, OWNER),
      ]);
      const history = await service.getCertificationHistory(1);
      expect(history.map((v) => v.cid).sort()).toEqual(['QmA', 'QmB']);
      expect(history.map((v) => v.version)).toEqual([1, 2]);
      expect(history[1].previousCid).toBe(history[0].cid);
      expect(JSON.parse(store.get('project:1:documents')!).sort()).toEqual(['QmA', 'QmB']);
    });

    it('ten concurrent writers through both entry points all land exactly once', async () => {
      await Promise.all([
        ...Array.from({ length: 5 }, (_, i) => service.updateProjectCertifications(1, { cids: [`QmU${i}`] }, OWNER)),
        ...Array.from({ length: 5 }, (_, i) => service.addCertification(1, `QmD${i}`)),
      ]);
      const history = await service.getCertificationHistory(1);
      expect(history).toHaveLength(10);
      expect(new Set(history.map((v) => v.cid)).size).toBe(10);
      expect(history.map((v) => v.version)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    });

    it('a matching expectedVersion is accepted', async () => {
      await service.updateProjectCertifications(1, { cids: ['QmA'] }, OWNER);
      const res = await service.updateProjectCertifications(1, { cids: ['QmB'], expectedVersion: 1 }, OWNER);
      expect(res.totalVersions).toBe(2);
    });
  });

  describe('conflict path: stale expectedVersion', () => {
    it('is refused with 409 and the current version when it would add a CID', async () => {
      await service.updateProjectCertifications(1, { cids: ['QmA'] }, OWNER);
      const attempt = service.updateProjectCertifications(1, { cids: ['QmB'], expectedVersion: 0 }, OWNER);
      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await attempt.catch((error: ConflictException) => {
        expect(error.getResponse()).toMatchObject({
          code: 'CERTIFICATION_VERSION_CONFLICT',
          expectedVersion: 0,
          currentVersion: 1,
        });
      });
      expect(await cids()).toEqual(['QmA']);
    });

    it('of two racing editors that read the same version, exactly one wins', async () => {
      const results = await Promise.allSettled([
        service.updateProjectCertifications(1, { cids: ['QmA'], expectedVersion: 0 }, OWNER),
        service.updateProjectCertifications(1, { cids: ['QmB'], expectedVersion: 0 }, OWNER),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
      expect(rejected.reason).toBeInstanceOf(ConflictException);
      expect(await cids()).toHaveLength(1);
    });

    it('a stale request that adds nothing is the idempotent no-op it is', async () => {
      await service.updateProjectCertifications(1, { cids: ['QmA', 'QmB'] }, OWNER);
      const res = await service.updateProjectCertifications(1, { cids: ['QmA'], expectedVersion: 0 }, OWNER);
      expect(res.addedCount).toBe(0);
      expect(res.totalVersions).toBe(2);
    });
  });

  describe('failure path', () => {
    it('a failed write neither corrupts history nor blocks the next writer', async () => {
      failNextSet = true;
      await expect(service.updateProjectCertifications(1, { cids: ['QmA'] }, OWNER)).rejects.toThrow('redis write failed');
      expect(await cids()).toEqual([]);
      await service.updateProjectCertifications(1, { cids: ['QmB'] }, OWNER);
      expect(await cids()).toEqual(['QmB']);
    });
  });

  describe('retry path', () => {
    it('a retry queued behind the original with the same idempotency key gets the original answer', async () => {
      const [first, retry] = await Promise.all([
        service.updateProjectCertifications(1, { cids: ['QmA'], idempotencyKey: 'k1' }, OWNER),
        service.updateProjectCertifications(1, { cids: ['QmA'], idempotencyKey: 'k1' }, OWNER),
      ]);
      expect(retry).toEqual(first);
      expect(first.addedCount).toBe(1);
      expect(await cids()).toEqual(['QmA']);
    });

    it('retrying after a 409 with the fresh version succeeds', async () => {
      await service.updateProjectCertifications(1, { cids: ['QmA'] }, OWNER);
      await expect(
        service.updateProjectCertifications(1, { cids: ['QmB'], expectedVersion: 0 }, OWNER),
      ).rejects.toBeInstanceOf(ConflictException);
      const res = await service.updateProjectCertifications(1, { cids: ['QmB'], expectedVersion: 1 }, OWNER);
      expect(res.addedCount).toBe(1);
    });
  });

  describe('authorization path', () => {
    it('a non-owner is refused before taking a place in the write queue', async () => {
      const results = await Promise.allSettled([
        service.updateProjectCertifications(1, { cids: ['QmX'] }, STRANGER),
        service.updateProjectCertifications(1, { cids: ['QmA'] }, OWNER),
      ]);
      expect(results[0].status).toBe('rejected');
      expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(ForbiddenException);
      expect(await cids()).toEqual(['QmA']);
    });
  });
});
