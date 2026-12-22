import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { KycService } from './kyc.service';
import { KycStoreService } from '../common/services/kyc-store.service';
import { KycStatus } from '../common/interfaces/authenticated-request.interface';

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const makeRedis = () => {
  const store = new Map<string, string>();
  return {
    store,
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => {
      store.set(k, v);
    }),
    del: jest.fn(async (k: string) => {
      store.delete(k);
    }),
  };
};

describe('KYC decision history with reviewer & evidence provenance (#610)', () => {
  const INVESTOR = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
  const REVIEWER = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBWMY';

  let tmpDir: string;
  let redis: ReturnType<typeof makeRedis>;
  let store: KycStoreService;
  let service: KycService;

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'kyc-provenance-'));
    process.env.KYC_STORE_DIR = tmpDir;
    redis = makeRedis();
    store = new KycStoreService();
    await store.onModuleInit();
    service = new KycService(redis as any, store);
  });

  afterEach(() => {
    delete process.env.KYC_STORE_DIR;
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('normal path: records chained decisions with reviewer role and SHA-256 evidence provenance', async () => {
    const docHash1 = sha256('passport-scan-v1');
    const docHash2 = sha256('accreditation-letter-v2');

    const first = await service.recordDecision({
      address: INVESTOR,
      toStatus: KycStatus.VERIFIED,
      reviewerAddress: REVIEWER,
      reviewerRole: 'senior_compliance_officer',
      reason: 'Identity and sanctions screening passed',
      providerReference: 'sumsub-ref-001',
      evidenceRefs: [
        { kind: 'ipfs_document', reference: 'QmPassportCid1', contentHash: docHash1, provider: 'sumsub' },
      ],
    });

    const second = await service.recordDecision({
      address: INVESTOR,
      toStatus: KycStatus.ACCREDITED,
      reviewerAddress: REVIEWER,
      reviewerRole: 'senior_compliance_officer',
      reason: 'Accredited investor net-worth letter verified',
      evidenceRefs: [
        { kind: 'ipfs_document', reference: 'QmAccredCid2', contentHash: docHash2, provider: 'manual' },
      ],
    });

    expect(first.entry.sequence).toBe(1);
    expect(first.entry.previousDecisionHash).toBeNull();
    expect(first.entry.decisionHash).toMatch(/^[a-f0-9]{64}$/);
    expect(second.entry.sequence).toBe(2);
    expect(second.entry.previousDecisionHash).toBe(first.entry.decisionHash);
    expect(second.entry.reviewerRole).toBe('senior_compliance_officer');
    expect(second.entry.evidenceRefs?.[0].contentHash).toBe(docHash2);

    const history = await service.getDecisionHistory(INVESTOR);
    expect(history.total).toBe(2);
    expect(history.provenance.valid).toBe(true);
    expect(history.provenance.chainedDecisions).toBe(2);
    expect(history.provenance.latestDecisionHash).toBe(second.entry.decisionHash);
  });

  it('retry path: identical idempotencyKey returns original decision without duplicating history', async () => {
    const docHash = sha256('kyc-bundle-retry');
    const first = await service.recordDecision({
      address: INVESTOR,
      toStatus: KycStatus.VERIFIED,
      reviewerAddress: REVIEWER,
      reason: 'Initial approval',
      idempotencyKey: 'kyc-req-42',
      evidenceRefs: [{ kind: 'provider_report', reference: 'rep-42', contentHash: docHash }],
    });

    const retry = await service.recordDecision({
      address: INVESTOR,
      toStatus: KycStatus.VERIFIED,
      reviewerAddress: REVIEWER,
      reason: 'Initial approval',
      idempotencyKey: 'kyc-req-42',
      evidenceRefs: [{ kind: 'provider_report', reference: 'rep-42', contentHash: docHash }],
    });

    expect(retry.isNew).toBe(false);
    expect(retry.entry.id).toBe(first.entry.id);
    const history = await service.getDecisionHistory(INVESTOR);
    expect(history.total).toBe(1);
    expect(history.provenance.valid).toBe(true);
  });

  it('failure & tamper detection: rejects invalid evidence hashes and detects tampered audit log lines', async () => {
    await expect(
      service.recordDecision({
        address: INVESTOR,
        toStatus: KycStatus.VERIFIED,
        reviewerAddress: REVIEWER,
        reason: 'Missing evidence',
        evidenceRefs: [],
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.recordDecision({
        address: INVESTOR,
        toStatus: KycStatus.VERIFIED,
        reviewerAddress: REVIEWER,
        reason: 'Malformed hash',
        evidenceRefs: [{ kind: 'doc', reference: 'Qm1', contentHash: 'not-a-sha256' }],
      }),
    ).rejects.toThrow(BadRequestException);

    await service.recordDecision({
      address: INVESTOR,
      toStatus: KycStatus.VERIFIED,
      reviewerAddress: REVIEWER,
      reason: 'Valid decision before tamper',
      evidenceRefs: [{ kind: 'doc', reference: 'QmValid', contentHash: sha256('valid') }],
    });

    const auditFile = join(tmpDir, 'kyc-audit.log.jsonl');
    const tampered = readFileSync(auditFile, 'utf8').replace(
      'Valid decision before tamper',
      'Tampered reason',
    );
    writeFileSync(auditFile, tampered, 'utf8');

    const verification = await service.verifyDecisionProvenance(INVESTOR);
    expect(verification.valid).toBe(false);
    expect(verification.violations.length).toBeGreaterThan(0);
  });

  it('authorization & recovery: rejects unauthorized reviewers and reconstructs snapshot from audit log after corruption', async () => {
    await expect(
      service.recordDecision({
        address: INVESTOR,
        toStatus: KycStatus.VERIFIED,
        reviewerAddress: '',
        reason: 'No actor',
        evidenceRefs: [{ kind: 'doc', reference: 'Qm1', contentHash: sha256('x') }],
      }),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.recordDecision({
        address: INVESTOR,
        toStatus: KycStatus.VERIFIED,
        reviewerAddress: REVIEWER,
        hasReviewerPermission: false,
        reason: 'Unauthorized reviewer',
        evidenceRefs: [{ kind: 'doc', reference: 'Qm1', contentHash: sha256('x') }],
      }),
    ).rejects.toThrow(ForbiddenException);

    await service.recordDecision({
      address: INVESTOR,
      toStatus: KycStatus.REJECTED,
      reviewerAddress: REVIEWER,
      reason: 'Sanctions match',
      evidenceRefs: [{ kind: 'sanctions_hit', reference: 'ofac-9', contentHash: sha256('ofac-9') }],
    });

    writeFileSync(join(tmpDir, 'kyc-records.json'), '{corrupted-json', 'utf8');
    const recoveredStore = new KycStoreService();
    await recoveredStore.onModuleInit();
    const recoveredService = new KycService(makeRedis() as any, recoveredStore);

    const recovered = await recoveredService.getRecord(INVESTOR);
    expect(recovered.status).toBe(KycStatus.REJECTED);
    expect(recovered.actor).toBe(REVIEWER);
    expect((await recoveredService.verifyDecisionProvenance(INVESTOR)).valid).toBe(true);
  });
});
