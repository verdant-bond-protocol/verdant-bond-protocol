import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { IpfsService, PinVerification } from './ipfs.service';
import { IpfsEvidenceQuorumService } from './ipfs-evidence-quorum.service';
import { IpfsEvidenceQuorumController } from './ipfs-evidence-quorum.controller';
import { buildControllerApp } from '../test/controller-guard.harness';
import { TestRole } from '../test/guard-role-mocks';
import { createGlobalValidationPipe } from '../common/pipes/global-validation.pipe';

const VALID_CID = 'QmTttqvnJq63tghnv38Uwkd7DWs9NZqfidavoZTisGKX3U';
const VALID_SHA256 = 'a'.repeat(64);

describe('IpfsEvidenceQuorumService & Controller (#775)', () => {
  let app: INestApplication;
  let verifyPin: jest.Mock<Promise<PinVerification[]>, [string, string?]>;
  let pin: jest.Mock<Promise<any>, [string]>;
  let service: IpfsEvidenceQuorumService;

  beforeEach(async () => {
    verifyPin = jest.fn();
    pin = jest.fn();

    app = await buildControllerApp(
      IpfsEvidenceQuorumController,
      [
        IpfsEvidenceQuorumService,
        {
          provide: IpfsService,
          useValue: { verifyPin, pin },
        },
      ],
      (a) => a.useGlobalPipes(createGlobalValidationPipe()),
    );
    service = app.get(IpfsEvidenceQuorumService);
    await app.listen(0);
  });

  afterEach(async () => {
    await app.close();
  });

  const postCheck = (body: Record<string, unknown>, role: TestRole = 'admin') =>
    request(app.getHttpServer())
      .post('/projects/evidence/quorum/check')
      .set('x-test-role', role)
      .send(body);

  const postRepair = (
    body: Record<string, unknown>,
    role: TestRole = 'admin',
    idempotencyKey?: string,
  ) => {
    const req = request(app.getHttpServer())
      .post('/projects/evidence/quorum/repair')
      .set('x-test-role', role);
    if (idempotencyKey) req.set('idempotency-key', idempotencyKey);
    return req.send(body);
  };

  describe('normal path: quorum verification and successful repair', () => {
    it('reports healthy when all configured providers meet quorum and match digest', async () => {
      verifyPin.mockResolvedValue([
        { provider: 'primary', retrievable: true, hashMatches: true },
        { provider: 'secondary', retrievable: true, hashMatches: true },
      ]);

      const res = await postCheck({
        cid: VALID_CID,
        expectedSha256Hex: VALID_SHA256,
        requiredQuorum: 2,
      }).expect(201);

      expect(res.body.status).toBe('healthy');
      expect(res.body.quorumMet).toBe(true);
      expect(res.body.healthyCount).toBe(2);
      expect(res.body.corruptedCount).toBe(0);
      expect(res.body.unreachableCount).toBe(0);
    });

    it('is a no-op when repairing an already-healthy CID', async () => {
      verifyPin.mockResolvedValue([
        { provider: 'primary', retrievable: true, hashMatches: true },
        { provider: 'secondary', retrievable: true, hashMatches: true },
      ]);

      const res = await postRepair({ cid: VALID_CID, requiredQuorum: 2 }).expect(201);
      expect(res.body.outcome).toBe('already_healthy');
      expect(res.body.repaired).toBe(false);
      expect(res.body.attempts).toBe(0);
      expect(pin).not.toHaveBeenCalled();
    });

    it('repairs a degraded/quorum-lost CID on the first re-pin attempt', async () => {
      verifyPin
        .mockResolvedValueOnce([
          { provider: 'primary', retrievable: true, hashMatches: true },
          { provider: 'secondary', retrievable: false, hashMatches: null },
        ])
        .mockResolvedValueOnce([
          { provider: 'primary', retrievable: true, hashMatches: true },
          { provider: 'secondary', retrievable: true, hashMatches: true },
        ]);
      pin.mockResolvedValue({ hash: VALID_CID, providers: [] });

      const res = await postRepair({
        cid: VALID_CID,
        expectedSha256Hex: VALID_SHA256,
        requiredQuorum: 2,
      }).expect(201);

      expect(res.body.outcome).toBe('repaired');
      expect(res.body.repaired).toBe(true);
      expect(res.body.escalationRequired).toBe(false);
      expect(res.body.attempts).toBe(1);
      expect(res.body.initial.status).toBe('quorum_lost');
      expect(res.body.final.status).toBe('healthy');
      expect(pin).toHaveBeenCalledTimes(1);
    });
  });

  describe('failure path: quorum loss, corruption halt, and input validation', () => {
    it('halts automatic repair and escalates immediately when digest mismatch is detected', async () => {
      verifyPin.mockResolvedValue([
        { provider: 'primary', retrievable: true, hashMatches: true },
        { provider: 'secondary', retrievable: true, hashMatches: false },
      ]);

      const res = await postRepair({
        cid: VALID_CID,
        expectedSha256Hex: VALID_SHA256,
        requiredQuorum: 2,
      }).expect(201);

      expect(res.body.outcome).toBe('escalation_required');
      expect(res.body.escalationRequired).toBe(true);
      expect(res.body.escalationReason).toContain('Digest mismatch');
      expect(res.body.attempts).toBe(0);
      expect(pin).not.toHaveBeenCalled();
    });

    it('escalates cleanly when re-pin fails across all bounded retries', async () => {
      verifyPin.mockResolvedValue([
        { provider: 'primary', retrievable: true, hashMatches: true },
        { provider: 'secondary', retrievable: false, hashMatches: null },
      ]);
      pin.mockRejectedValue(new Error('secondary provider 503'));

      const res = await postRepair({
        cid: VALID_CID,
        requiredQuorum: 2,
        maxRetries: 2,
      }).expect(201);

      expect(res.body.outcome).toBe('escalation_required');
      expect(res.body.escalationRequired).toBe(true);
      expect(res.body.attempts).toBe(2);
      expect(res.body.errors).toHaveLength(2);
      expect(res.body.errors[0]).toContain('secondary provider 503');
      expect(pin).toHaveBeenCalledTimes(2);
    });

    it('rejects invalid CID, invalid SHA-256, or out-of-range requiredQuorum with 400', async () => {
      await postCheck({ cid: 'bad cid!' }).expect(400);
      await postCheck({ cid: VALID_CID, expectedSha256Hex: 'not-hex' }).expect(400);
      await postRepair({ cid: VALID_CID, maxRetries: 10 }).expect(400);

      verifyPin.mockResolvedValue([{ provider: 'primary', retrievable: true, hashMatches: null }]);
      await postCheck({ cid: VALID_CID, requiredQuorum: 3 }).expect(400);
    });
  });

  describe('retry path: transient recovery and idempotent repair replay', () => {
    it('recovers on retry attempt 2 after a transient pin failure', async () => {
      verifyPin
        .mockResolvedValueOnce([
          { provider: 'primary', retrievable: true, hashMatches: null },
          { provider: 'secondary', retrievable: false, hashMatches: null },
        ])
        .mockResolvedValueOnce([
          { provider: 'primary', retrievable: true, hashMatches: null },
          { provider: 'secondary', retrievable: false, hashMatches: null },
        ])
        .mockResolvedValueOnce([
          { provider: 'primary', retrievable: true, hashMatches: null },
          { provider: 'secondary', retrievable: true, hashMatches: null },
        ]);
      pin
        .mockRejectedValueOnce(new Error('transient timeout'))
        .mockResolvedValueOnce({ hash: VALID_CID, providers: [] });

      const res = await postRepair({
        cid: VALID_CID,
        requiredQuorum: 2,
        maxRetries: 3,
      }).expect(201);

      expect(res.body.outcome).toBe('repaired');
      expect(res.body.repaired).toBe(true);
      expect(res.body.attempts).toBe(2);
      expect(res.body.errors).toEqual(['attempt 1: transient timeout']);
      expect(pin).toHaveBeenCalledTimes(2);
    });

    it('returns cached repair result on idempotent replay and 409 on parameter mismatch', async () => {
      verifyPin.mockResolvedValue([
        { provider: 'primary', retrievable: true, hashMatches: true },
        { provider: 'secondary', retrievable: true, hashMatches: true },
      ]);

      const key = 'ipfs-repair-idem-1';
      const first = await postRepair({ cid: VALID_CID, requiredQuorum: 2 }, 'admin', key).expect(201);
      const second = await postRepair({ cid: VALID_CID, requiredQuorum: 2 }, 'admin', key).expect(201);

      expect(second.body).toEqual(first.body);
      expect(verifyPin).toHaveBeenCalledTimes(1);

      await postRepair({ cid: VALID_CID, requiredQuorum: 1 }, 'admin', key).expect(409);
    });
  });

  describe('authorization path: admin-only access enforced before service execution', () => {
    it('rejects unauthenticated (anon) callers with 401', async () => {
      await postCheck({ cid: VALID_CID }, 'anon').expect(401);
      await postRepair({ cid: VALID_CID }, 'anon').expect(401);
      expect(verifyPin).not.toHaveBeenCalled();
    });

    it.each<TestRole>(['user', 'verified', 'provider'])(
      'rejects non-admin role %s before invoking quorum service',
      async (role) => {
        const checkSpy = jest.spyOn(service, 'checkQuorum');
        const repairSpy = jest.spyOn(service, 'repairEvidence');

        const checkRes = await postCheck({ cid: VALID_CID }, role);
        const repairRes = await postRepair({ cid: VALID_CID }, role);

        expect([401, 403]).toContain(checkRes.status);
        expect([401, 403]).toContain(repairRes.status);
        expect(checkSpy).not.toHaveBeenCalled();
        expect(repairSpy).not.toHaveBeenCalled();
      },
    );
  });
});
