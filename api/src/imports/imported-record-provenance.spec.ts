import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Keypair } from '@stellar/stellar-sdk';
import { AuditService } from '../audit/audit.service';
import { generateProvenanceKeyPair, sha256Hex } from './evidence-provenance';
import { EvidenceProvenanceService, ProvenanceActor } from './evidence-provenance.service';
import { ImportBatch, ImportTraceEntry } from './import.interface';
import { ImportedRecordProvenanceService } from './imported-record-provenance.service';

describe('ImportedRecordProvenanceService (#652)', () => {
  let service: ImportedRecordProvenanceService;
  let evidenceProvenance: EvidenceProvenanceService;

  const admin: ProvenanceActor = { id: 'admin-1', roles: ['ADMIN'] };
  const reader: ProvenanceActor = { id: 'user-1', roles: ['INVESTOR'] };

  function makeTraceEntry(overrides: Partial<ImportTraceEntry> = {}): ImportTraceEntry {
    return {
      batchId: 'batch-1',
      rowIndex: 0,
      line: 1,
      fingerprint: sha256Hex('row-0'),
      key: 'GADDR0001',
      action: 'create',
      before: null,
      after: { address: 'GADDR0001', status: 'verified' },
      appliedAt: '2026-01-01T00:00:00.000Z',
      actor: 'admin-1',
      ...overrides,
    };
  }

  function makeCommittedBatch(entries: ImportTraceEntry[]): ImportBatch {
    return {
      id: 'batch-1',
      kind: 'kyc_attestation',
      status: 'committed',
      actor: 'admin-1',
      sourceName: 'kyc-2026.csv',
      format: 'csv',
      sourceSha256: sha256Hex('raw-csv-bytes'),
      previewHash: sha256Hex('preview-hash'),
      duplicateOf: null,
      createdAt: '2026-01-01T00:00:00.000Z',
      previewExpiresAt: '2026-01-01T00:30:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z',
      rows: [],
      trace: entries,
      attempts: {},
      lastError: null,
      rollbackConflicts: [],
      summary: {
        total: entries.length,
        accepted: entries.length,
        quarantined: 0,
        create: entries.length,
        update: 0,
        noop: 0,
        applied: entries.length,
        rolledBack: 0,
      },
    };
  }

  beforeEach(async () => {
    const module = await Test.createTestingModule({
      providers: [EvidenceProvenanceService, ImportedRecordProvenanceService, AuditService],
    }).compile();

    evidenceProvenance = module.get(EvidenceProvenanceService);
    service = module.get(ImportedRecordProvenanceService);
  });

  it('attests committed records and verifies per-record Merkle proofs (Ed25519 SPKI & Stellar)', async () => {
    const spki = generateProvenanceKeyPair();
    evidenceProvenance.registerTrustedSigner(spki.publicKey, 'spki-importer', admin);

    const stellarKp = Keypair.random();
    evidenceProvenance.registerTrustedSigner(stellarKp.publicKey(), 'stellar-importer', admin);

    const e0 = makeTraceEntry({ rowIndex: 0, key: 'GADDR_A' });
    const e1 = makeTraceEntry({
      rowIndex: 1,
      line: 2,
      key: 'GADDR_B',
      fingerprint: sha256Hex('row-1'),
      after: { address: 'GADDR_B', status: 'accredited' },
    });
    const batch = makeCommittedBatch([e0, e1]);

    const attested = await service.attestCommittedBatch(
      batch,
      { algorithm: 'ed25519-spki', privateKey: spki.privateKey, publicKey: spki.publicKey },
      admin,
    );

    expect(attested.receipts).toHaveLength(2);
    expect(service.verifyImportedRecord('GADDR_A', { expectedEntry: e0 }).ok).toBe(true);
    expect(service.verifyImportedRecord('GADDR_B', { expectedEntry: e1 }).ok).toBe(true);

    const batch2 = { ...makeCommittedBatch([e0]), id: 'batch-2', trace: [{ ...e0, batchId: 'batch-2' }] };
    const attested2 = await service.attestCommittedBatch(
      batch2,
      { algorithm: 'stellar-ed25519', secretSeed: stellarKp.secret() },
      admin,
    );
    expect(attested2.storedProvenance.provenance.attestation.algorithm).toBe('stellar-ed25519');
    expect(
      service.verifyImportedRecord('GADDR_A', {
        provenanceId: attested2.storedProvenance.provenance.provenanceId,
        expectedEntry: batch2.trace[0],
      }).ok,
    ).toBe(true);
  });

  it('rejects tampered payloads, invalid Merkle proofs, and untrusted signers', async () => {
    const spki = generateProvenanceKeyPair();
    evidenceProvenance.registerTrustedSigner(spki.publicKey, 'spki-importer', admin);

    const e0 = makeTraceEntry({ rowIndex: 0, key: 'GADDR_A' });
    const batch = makeCommittedBatch([e0]);
    const attested = await service.attestCommittedBatch(
      batch,
      { algorithm: 'ed25519-spki', privateKey: spki.privateKey, publicKey: spki.publicKey },
      admin,
    );

    const tamperedEntry = { ...e0, after: { address: 'GADDR_A', status: 'rejected' } };
    const tamperedCheck = service.verifyImportedRecord('GADDR_A', { expectedEntry: tamperedEntry });
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.reasons).toContain('merkle_proof_invalid');

    const badReceipt = { ...attested.receipts[0], leafHash: sha256Hex('forged') };
    const proofCheck = service.verifyImportedRecord('GADDR_A', { receiptOverride: badReceipt });
    expect(proofCheck.ok).toBe(false);
    expect(proofCheck.reasons).toContain('merkle_proof_invalid');

    evidenceProvenance.revokeTrustedSigner(spki.publicKey, 'key rotated', admin);
    const revokedSignerCheck = service.verifyImportedRecord('GADDR_A', { expectedEntry: e0 });
    expect(revokedSignerCheck.ok).toBe(false);
    expect(revokedSignerCheck.reasons).toContain('revoked_signer');
  });

  it('is idempotent on retry without advancing chain head or duplicating receipts', async () => {
    const spki = generateProvenanceKeyPair();
    evidenceProvenance.registerTrustedSigner(spki.publicKey, 'spki-importer', admin);

    const e0 = makeTraceEntry({ rowIndex: 0, key: 'GADDR_A' });
    const batch = makeCommittedBatch([e0]);

    const first = await service.attestCommittedBatch(
      batch,
      { algorithm: 'ed25519-spki', privateKey: spki.privateKey, publicKey: spki.publicKey },
      admin,
    );
    const headAfterFirst = evidenceProvenance.getChainHead('kyc_attestation');

    const retry = await service.attestCommittedBatch(
      batch,
      { algorithm: 'ed25519-spki', privateKey: spki.privateKey, publicKey: spki.publicKey },
      admin,
    );

    expect(retry.storedProvenance.provenance.envelopeDigest).toBe(
      first.storedProvenance.provenance.envelopeDigest,
    );
    expect(evidenceProvenance.getChainHead('kyc_attestation')).toBe(headAfterFirst);
    expect(service.getRecordReceipts('GADDR_A')).toHaveLength(1);
  });

  it('enforces admin authorization and rejects invalid batches', async () => {
    const spki = generateProvenanceKeyPair();
    const e0 = makeTraceEntry({ rowIndex: 0, key: 'GADDR_A' });
    const batch = makeCommittedBatch([e0]);

    await expect(
      service.attestCommittedBatch(
        batch,
        { algorithm: 'ed25519-spki', privateKey: spki.privateKey, publicKey: spki.publicKey },
        reader,
      ),
    ).rejects.toThrow(ForbiddenException);

    await expect(
      service.attestCommittedBatch(
        { ...batch, status: 'previewed' },
        { algorithm: 'ed25519-spki', privateKey: spki.privateKey, publicKey: spki.publicKey },
        admin,
      ),
    ).rejects.toThrow(BadRequestException);
  });

  it('revokes batch and per-record provenance on rollback and fails closed thereafter', async () => {
    const spki = generateProvenanceKeyPair();
    evidenceProvenance.registerTrustedSigner(spki.publicKey, 'spki-importer', admin);

    const e0 = makeTraceEntry({ rowIndex: 0, key: 'GADDR_A' });
    const batch = makeCommittedBatch([e0]);
    await service.attestCommittedBatch(
      batch,
      { algorithm: 'ed25519-spki', privateKey: spki.privateKey, publicKey: spki.publicKey },
      admin,
    );

    await expect(
      service.rollbackBatchProvenance('batch-1', 'operator rollback', reader),
    ).rejects.toThrow(ForbiddenException);

    const rolledBack = await service.rollbackBatchProvenance('batch-1', 'operator rollback', admin);
    expect(rolledBack.storedProvenance.status).toBe('revoked');
    expect(rolledBack.receipts[0].status).toBe('revoked');

    // Idempotent retry on rollback
    const rolledBackRetry = await service.rollbackBatchProvenance('batch-1', 'operator rollback', admin);
    expect(rolledBackRetry.storedProvenance.status).toBe('revoked');

    const verifyAfter = service.verifyImportedRecord('GADDR_A', { expectedEntry: e0 });
    expect(verifyAfter.ok).toBe(false);
    expect(verifyAfter.reasons).toContain('revoked_provenance');
  });
});
