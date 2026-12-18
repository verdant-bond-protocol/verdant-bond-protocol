import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { Keypair } from '@stellar/stellar-sdk';
import { AuditService } from '../audit/audit.service';
import { KycService } from '../auth/kyc.service';
import { KycStoreService } from '../common/services/kyc-store.service';
import { RedisService } from '../common/services/redis.service';
import { ImportPipelineService } from './import-pipeline.service';
import { KycImportSink } from './kyc-import.sink';
import {
  EVIDENCE_PROVENANCE_SCHEMA_VERSION,
  computeEvidenceMerkleRoot,
  generateEvidenceMerkleProof,
  generateProvenanceKeyPair,
  sha256Hex,
  signImportedEvidenceProvenance,
  verifyEvidenceMerkleProof,
  verifyImportedEvidenceProvenance,
} from './evidence-provenance';
import { EvidenceProvenanceService, ProvenanceActor } from './evidence-provenance.service';

const ADMIN: ProvenanceActor = { id: 'GADMIN_OPS_1', roles: ['ADMIN'] };
const INVESTOR: ProvenanceActor = { id: 'GINVESTOR_1', roles: ['investor'] };
const ANONYMOUS: ProvenanceActor = { id: '', roles: [] };

function fakeRedis(): RedisService {
  const data = new Map<string, string>();
  return {
    get: jest.fn(async (k: string) => data.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => {
      data.set(k, v);
    }),
    del: jest.fn(async (k: string) => {
      data.delete(k);
    }),
  } as unknown as RedisService;
}

describe('Cryptographic provenance for imported evidence (#701)', () => {
  describe('Merkle tree & inclusion proofs (pure primitives)', () => {
    it('builds deterministic Merkle roots and verifies O(log n) proofs for odd and even leaf counts', () => {
      for (const count of [1, 2, 3, 5, 8, 13]) {
        const leaves = Array.from({ length: count }, (_, i) => sha256Hex(`evidence-row-${i}`));
        const root = computeEvidenceMerkleRoot(leaves);
        expect(root).toMatch(/^[0-9a-f]{64}$/);
        expect(computeEvidenceMerkleRoot(leaves)).toBe(root);

        for (let i = 0; i < count; i++) {
          const proof = generateEvidenceMerkleProof(leaves, i);
          expect(proof.length).toBeLessThanOrEqual(Math.ceil(Math.log2(Math.max(1, count))));
          expect(verifyEvidenceMerkleProof(leaves[i], proof, root)).toBe(true);
          expect(verifyEvidenceMerkleProof(sha256Hex(`tampered-${i}`), proof, root)).toBe(false);
        }
      }
    });

    it('prevents CVE-2012-2459 duplicate-last-leaf collisions via exact RFC 6962 splitting', () => {
      const a = sha256Hex('leaf-a');
      const b = sha256Hex('leaf-b');
      const c = sha256Hex('leaf-c');
      expect(computeEvidenceMerkleRoot([a, b, c])).not.toBe(computeEvidenceMerkleRoot([a, b, c, c]));
      expect(computeEvidenceMerkleRoot([])).toBe(sha256Hex(''));
    });

    it('rejects out-of-bounds leaf indices and malformed roots', () => {
      const leaves = [sha256Hex('a'), sha256Hex('b')];
      expect(() => generateEvidenceMerkleProof(leaves, -1)).toThrow(RangeError);
      expect(() => generateEvidenceMerkleProof(leaves, 2)).toThrow(RangeError);
      expect(verifyEvidenceMerkleProof(leaves[0], [], 'not-hex')).toBe(false);
    });
  });

  describe('Ed25519 signing & offline verification (SPKI PEM and Stellar StrKey)', () => {
    const payload = '{"project":"VCS-1234","sequesteredKg":50000}';
    const contentSha256 = sha256Hex(payload);
    const leaves = [sha256Hex('row-0'), sha256Hex('row-1'), sha256Hex('row-2')];
    const canonicalDigest = sha256Hex(JSON.stringify(leaves));

    it('normal path: signs and verifies with Ed25519 SPKI PEM keypair and Merkle item proof', () => {
      const pair = generateProvenanceKeyPair();
      const provenance = signImportedEvidenceProvenance(
        {
          evidenceType: 'oracle_report',
          batchId: 'batch-spki-1',
          sourceName: 'verra-q1.json',
          sourceUri: 'ipfs://QmTttqvnJq63tghnv38Uwkd7DWs9NZqfidavoZTisGKX3U',
          contentSha256,
          canonicalDigest,
          leafHashes: leaves,
          importedBy: ADMIN.id,
        },
        { algorithm: 'ed25519-spki', privateKey: pair.privateKey, publicKey: pair.publicKey },
      );

      const proof = generateEvidenceMerkleProof(leaves, 1);
      const verification = verifyImportedEvidenceProvenance(provenance, {
        expectedContentSha256: contentSha256,
        expectedMerkleRoot: computeEvidenceMerkleRoot(leaves),
        trustedSigners: [pair.publicKey],
        itemProof: { leafHash: leaves[1], proof },
      });
      expect(verification).toEqual({ ok: true, reasons: [] });
    });

    it('normal path: signs and verifies with native Stellar Ed25519 Keypair (StrKey G.../S...)', () => {
      const kp = Keypair.random();
      const provenance = signImportedEvidenceProvenance(
        {
          evidenceType: 'project_document',
          batchId: 'batch-stellar-1',
          sourceName: 'prospectus.pdf',
          contentSha256,
          canonicalDigest,
          leafHashes: leaves,
          importedBy: kp.publicKey(),
        },
        { algorithm: 'stellar-ed25519', secretSeed: kp.secret() },
      );

      expect(provenance.attestation.signerPublicKey).toBe(kp.publicKey());
      const verification = verifyImportedEvidenceProvenance(provenance, {
        expectedContentSha256: contentSha256,
        trustedSigners: new Set([kp.publicKey()]),
      });
      expect(verification).toEqual({ ok: true, reasons: [] });
    });

    it('failure path: detects payload tampering, forged signature, wrong keyId, and untrusted/revoked signers', () => {
      const kp = Keypair.random();
      const otherKp = Keypair.random();
      const provenance = signImportedEvidenceProvenance(
        {
          evidenceType: 'external_audit',
          contentSha256,
          canonicalDigest,
          leafHashes: leaves,
          importedBy: ADMIN.id,
        },
        { algorithm: 'stellar-ed25519', secretSeed: kp.secret() },
      );

      // Tampered itemCount invalidates envelopeDigest and signature.
      const tamperedBody = { ...provenance, itemCount: 999 };
      const r1 = verifyImportedEvidenceProvenance(tamperedBody);
      expect(r1.ok).toBe(false);
      expect(r1.reasons).toEqual(expect.arrayContaining(['envelope_digest_mismatch', 'signature_mismatch']));

      // Tampered signature byte.
      const badSig = Buffer.from(provenance.attestation.signature, 'base64');
      badSig[0] ^= 0xff;
      const r2 = verifyImportedEvidenceProvenance({
        ...provenance,
        attestation: { ...provenance.attestation, signature: badSig.toString('base64') },
      });
      expect(r2.ok).toBe(false);
      expect(r2.reasons).toContain('signature_mismatch');

      // Untrusted signer.
      const r3 = verifyImportedEvidenceProvenance(provenance, { trustedSigners: [otherKp.publicKey()] });
      expect(r3.ok).toBe(false);
      expect(r3.reasons).toContain('untrusted_signer');

      // Revoked signer.
      const r4 = verifyImportedEvidenceProvenance(provenance, {
        trustedSigners: [kp.publicKey()],
        revokedSigners: [kp.publicKey()],
      });
      expect(r4.ok).toBe(false);
      expect(r4.reasons).toContain('revoked_signer');

      // Unsupported schema version & wrong keyId.
      const r5 = verifyImportedEvidenceProvenance({
        ...provenance,
        schemaVersion: EVIDENCE_PROVENANCE_SCHEMA_VERSION + 1,
        attestation: { ...provenance.attestation, keyId: '0000000000000000' },
      });
      expect(r5.ok).toBe(false);
      expect(r5.reasons).toEqual(expect.arrayContaining(['unsupported_version', 'key_id_mismatch']));
    });
  });

  describe('EvidenceProvenanceService (authorization, retries, chain lineage, rollback & ImportPipeline integration)', () => {
    let dir: string;
    let store: KycStoreService;
    let kyc: KycService;
    let sink: KycImportSink;
    let audit: AuditService;
    let pipeline: ImportPipelineService;
    let provenanceService: EvidenceProvenanceService;
    let clock: number;
    let signerKp: Keypair;

    const NOW = Date.parse('2026-10-18T12:00:00Z');
    const IN_ONE_YEAR = NOW + 365 * 24 * 60 * 60 * 1000;

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenance-import-'));
      process.env.KYC_STORE_DIR = dir;
      store = new KycStoreService();
      await store.onModuleInit();
      kyc = new KycService(fakeRedis(), store);
      sink = new KycImportSink(kyc, store);
      audit = new AuditService();
      pipeline = new ImportPipelineService(sink, audit);
      provenanceService = new EvidenceProvenanceService(audit);
      clock = NOW;
      sink.now = () => clock;
      pipeline.now = () => clock;
      provenanceService.now = () => clock;
      signerKp = Keypair.random();
    });

    afterEach(() => {
      fs.rmSync(dir, { recursive: true, force: true });
      delete process.env.KYC_STORE_DIR;
    });

    it('normal path: attests a committed ImportPipelineService batch, verifies Merkle row proof, and chains batches', async () => {
      provenanceService.registerTrustedSigner(signerKp.publicKey(), 'kyc-ingestor-primary', ADMIN);

      const addr1 = Keypair.random().publicKey();
      const addr2 = Keypair.random().publicKey();
      const batch1 = await pipeline.preview({
        kind: 'kyc_attestation',
        format: 'json',
        sourceName: 'kyc-drop-1.json',
        rows: [
          { address: addr1, status: 'verified', providerReference: 'prov-1', expiresAt: new Date(IN_ONE_YEAR).toISOString() },
          { address: addr2, status: 'verified', providerReference: 'prov-2', expiresAt: new Date(IN_ONE_YEAR).toISOString() },
        ],
        actor: ADMIN.id,
      });
      const committed1 = await pipeline.commit(batch1.id, { previewHash: batch1.previewHash, actor: ADMIN.id });

      const attested1 = await provenanceService.attestImportBatch(
        committed1,
        { algorithm: 'stellar-ed25519', secretSeed: signerKp.secret() },
        ADMIN,
      );

      expect(attested1.status).toBe('active');
      expect(attested1.provenance.previousProvenanceHash).toBeNull();
      expect(attested1.provenance.contentSha256).toBe(committed1.sourceSha256);
      expect(attested1.provenance.itemCount).toBe(2);

      const leafHashes = committed1.rows.map((r) => r.fingerprint);
      const proofForRow1 = provenanceService.buildItemInclusionProof(leafHashes, 1);
      expect(
        provenanceService.verifyProvenance(attested1.provenance, {
          expectedContentSha256: committed1.sourceSha256,
          itemProof: { leafHash: leafHashes[1], proof: proofForRow1 },
        }),
      ).toEqual({ ok: true, reasons: [] });

      // Second batch links to the first batch's envelopeDigest.
      clock += 60_000;
      const addr3 = Keypair.random().publicKey();
      const batch2 = await pipeline.preview({
        kind: 'kyc_attestation',
        format: 'json',
        sourceName: 'kyc-drop-2.json',
        rows: [
          { address: addr3, status: 'accredited', providerReference: 'prov-3', expiresAt: new Date(IN_ONE_YEAR).toISOString() },
        ],
        actor: ADMIN.id,
      });
      const attested2 = await provenanceService.attestImportBatch(
        batch2,
        { algorithm: 'stellar-ed25519', secretSeed: signerKp.secret() },
        ADMIN,
      );
      expect(attested2.provenance.previousProvenanceHash).toBe(attested1.provenance.envelopeDigest);
      expect(
        provenanceService.verifyProvenance(attested2.provenance, {
          expectedPreviousHash: attested1.provenance.envelopeDigest,
        }),
      ).toEqual({ ok: true, reasons: [] });
    });

    it('retry path: idempotent re-attestation returns the exact same envelope without advancing chain head', async () => {
      provenanceService.registerTrustedSigner(signerKp.publicKey(), 'primary', ADMIN);
      const contentSha256 = sha256Hex('stable-import-payload');
      const leaves = [sha256Hex('leaf-a'), sha256Hex('leaf-b')];

      const first = await provenanceService.attestImportedEvidence(
        {
          evidenceType: 'oracle_report',
          batchId: 'batch-retry-1',
          contentSha256,
          leafHashes: leaves,
          signer: { algorithm: 'stellar-ed25519', secretSeed: signerKp.secret() },
          idempotencyKey: 'idem-oracle-1',
        },
        ADMIN,
      );
      clock += 30_000;
      const retry = await provenanceService.attestImportedEvidence(
        {
          evidenceType: 'oracle_report',
          batchId: 'batch-retry-1',
          contentSha256,
          leafHashes: leaves,
          signer: { algorithm: 'stellar-ed25519', secretSeed: signerKp.secret() },
          idempotencyKey: 'idem-oracle-1',
        },
        ADMIN,
      );

      expect(retry).toEqual(first);
      expect(provenanceService.getChainHead('oracle_report')).toBe(first.provenance.envelopeDigest);
    });

    it('failure path: refuses unregistered or revoked signers and invalid digest formats', async () => {
      const unregisteredKp = Keypair.random();
      await expect(
        provenanceService.attestImportedEvidence(
          {
            evidenceType: 'oracle_report',
            contentSha256: sha256Hex('x'),
            leafHashes: [sha256Hex('l1')],
            signer: { algorithm: 'stellar-ed25519', secretSeed: unregisteredKp.secret() },
          },
          ADMIN,
        ),
      ).rejects.toBeInstanceOf(ForbiddenException);

      provenanceService.registerTrustedSigner(signerKp.publicKey(), 'valid-signer', ADMIN);
      await expect(
        provenanceService.attestImportedEvidence(
          {
            evidenceType: 'oracle_report',
            contentSha256: 'not-a-sha256',
            leafHashes: [sha256Hex('l1')],
            signer: { algorithm: 'stellar-ed25519', secretSeed: signerKp.secret() },
          },
          ADMIN,
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(() => provenanceService.getProvenance('missing-id')).toThrow(NotFoundException);
    });

    it('authorization path: non-admin and anonymous callers are denied all provenance mutations', async () => {
      provenanceService.registerTrustedSigner(signerKp.publicKey(), 'primary', ADMIN);
      const valid = await provenanceService.attestImportedEvidence(
        {
          evidenceType: 'external_audit',
          contentSha256: sha256Hex('audit-doc'),
          leafHashes: [sha256Hex('a1')],
          signer: { algorithm: 'stellar-ed25519', secretSeed: signerKp.secret() },
        },
        ADMIN,
      );

      for (const unauthorized of [INVESTOR, ANONYMOUS]) {
        expect(() => provenanceService.registerTrustedSigner(Keypair.random().publicKey(), 'rogue', unauthorized)).toThrow(
          ForbiddenException,
        );
        expect(() => provenanceService.revokeTrustedSigner(signerKp.publicKey(), 'malicious', unauthorized)).toThrow(
          ForbiddenException,
        );
        await expect(
          provenanceService.attestImportedEvidence(
            {
              evidenceType: 'external_audit',
              contentSha256: sha256Hex('spoof'),
              leafHashes: [sha256Hex('s1')],
              signer: { algorithm: 'stellar-ed25519', secretSeed: signerKp.secret() },
            },
            unauthorized,
          ),
        ).rejects.toBeInstanceOf(ForbiddenException);
        await expect(
          provenanceService.revokeProvenance(valid.provenance.provenanceId, 'spoof', unauthorized),
        ).rejects.toBeInstanceOf(ForbiddenException);
      }

      // Active provenance remains untouched after rejected unauthorized attempts.
      expect(provenanceService.verifyProvenance(valid.provenance)).toEqual({ ok: true, reasons: [] });
    });

    it('rollback & key-rotation recovery path: revoking provenance or signer fails verification closed while preserving audit trail', async () => {
      const kp1 = Keypair.random();
      const kp2 = Keypair.random();
      provenanceService.registerTrustedSigner(kp1.publicKey(), 'signer-v1', ADMIN);
      provenanceService.registerTrustedSigner(kp2.publicKey(), 'signer-v2', ADMIN);

      const rec1 = await provenanceService.attestImportedEvidence(
        {
          evidenceType: 'kyc_attestation',
          batchId: 'batch-rb-1',
          contentSha256: sha256Hex('payload-1'),
          leafHashes: [sha256Hex('r1')],
          signer: { algorithm: 'stellar-ed25519', secretSeed: kp1.secret() },
        },
        ADMIN,
      );
      const rec2 = await provenanceService.attestImportedEvidence(
        {
          evidenceType: 'kyc_attestation',
          batchId: 'batch-rb-2',
          contentSha256: sha256Hex('payload-2'),
          leafHashes: [sha256Hex('r2')],
          signer: { algorithm: 'stellar-ed25519', secretSeed: kp2.secret() },
        },
        ADMIN,
      );

      // Rollback batch-rb-1 -> revoke its provenance (idempotent on retry).
      const revoked1 = await provenanceService.revokeProvenance(rec1.provenance.provenanceId, 'batch rolled back', ADMIN);
      const revoked1Retry = await provenanceService.revokeProvenance(rec1.provenance.provenanceId, 'duplicate', ADMIN);
      expect(revoked1.status).toBe('revoked');
      expect(revoked1Retry).toEqual(revoked1);
      expect(provenanceService.verifyProvenance(rec1.provenance)).toEqual({
        ok: false,
        reasons: ['revoked_provenance'],
      });

      // Key rotation: revoking kp1 does not invalidate rec2 signed by kp2.
      provenanceService.revokeTrustedSigner(kp1.publicKey(), 'rotated to signer-v2', ADMIN);
      expect(provenanceService.verifyProvenance(rec2.provenance)).toEqual({ ok: true, reasons: [] });
      expect(provenanceService.verifyProvenance(rec1.provenance).reasons).toEqual(
        expect.arrayContaining(['revoked_signer', 'revoked_provenance']),
      );
      expect((await audit.verifyEntity('evidence_provenance', rec1.provenance.provenanceId)).ok).toBe(true);
    });
  });
});
