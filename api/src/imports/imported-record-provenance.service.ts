import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { stableStringify } from '../audit/audit.canonical';
import { ImportBatch, ImportTraceEntry } from './import.interface';
import {
  MerkleProofStep,
  ProvenanceFailureCode,
  ProvenanceSigner,
  generateEvidenceMerkleProof,
  sha256Hex,
  verifyEvidenceMerkleProof,
} from './evidence-provenance';
import {
  EvidenceProvenanceService,
  ProvenanceActor,
  StoredEvidenceProvenance,
} from './evidence-provenance.service';

export interface ImportedRecordProvenanceReceipt {
  provenanceId: string;
  batchId: string;
  kind: ImportBatch['kind'];
  recordKey: string;
  rowIndex: number;
  fingerprint: string;
  leafHash: string;
  merkleRoot: string;
  merkleProof: MerkleProofStep[];
  envelopeDigest: string;
  keyId: string;
  signerPublicKey: string;
  attestedBy: string;
  attestedAt: string;
  status: 'active' | 'revoked';
  revokedAt: string | null;
  revocationReason: string | null;
}

export interface BatchProvenanceAttestationResult {
  storedProvenance: StoredEvidenceProvenance;
  receipts: ImportedRecordProvenanceReceipt[];
}

export interface ImportedRecordVerificationResult {
  ok: boolean;
  reasons: ProvenanceFailureCode[];
  receipt?: ImportedRecordProvenanceReceipt;
}

/**
 * Cryptographic provenance for committed imported records (#652).
 *
 * Bridges `ImportPipelineService` trace entries to `EvidenceProvenanceService`
 * without altering the `ImportBatch` wire contract:
 *  - Commits each applied record into a deterministic leaf hash and RFC 6962
 *    Merkle inclusion proof bound to the batch's signed provenance envelope.
 *  - Supports idempotent retries keyed by batch id, preview hash, and applied count.
 *  - Enforces admin authorization for attestation and rollback revocation.
 *  - Fails closed when a record payload, Merkle proof, signer, or batch
 *    provenance status is tampered or revoked.
 */
@Injectable()
export class ImportedRecordProvenanceService {
  private readonly logger = new Logger(ImportedRecordProvenanceService.name);
  private readonly batchToProvenanceId = new Map<string, string>();
  private readonly batchReceipts = new Map<string, ImportedRecordProvenanceReceipt[]>();
  private readonly receiptsByKey = new Map<string, ImportedRecordProvenanceReceipt[]>();

  now: () => number = Date.now;

  constructor(
    private readonly evidenceProvenance: EvidenceProvenanceService,
    @Optional() private readonly audit?: AuditService,
  ) {}

  /**
   * Compute the deterministic cryptographic leaf digest for an imported trace entry.
   */
  computeTraceLeafHash(entry: ImportTraceEntry): string {
    return sha256Hex(
      stableStringify({
        batchId: entry.batchId,
        rowIndex: entry.rowIndex,
        key: entry.key,
        fingerprint: entry.fingerprint,
        action: entry.action,
        after: entry.after,
      }),
    );
  }

  /**
   * Attest all active (non-rolled-back) applied records of an `ImportBatch` and
   * generate per-record Merkle inclusion receipts.
   */
  async attestCommittedBatch(
    batch: ImportBatch,
    signer: ProvenanceSigner,
    actor: ProvenanceActor,
    options: { sourceUri?: string | null; idempotencyKey?: string } = {},
  ): Promise<BatchProvenanceAttestationResult> {
    this.assertAdmin(actor);

    if (!batch || (batch.status !== 'committed' && batch.status !== 'partially_committed')) {
      throw new BadRequestException(
        `Batch ${batch?.id ?? '<unknown>'} must be committed or partially_committed to attest record provenance`,
      );
    }

    const activeEntries = batch.trace.filter((t) => !t.rolledBackAt);
    if (activeEntries.length === 0) {
      throw new BadRequestException(`Batch ${batch.id} has no active applied records to attest`);
    }

    const existingProvenanceId = this.batchToProvenanceId.get(batch.id);
    const existingReceipts = this.batchReceipts.get(batch.id);
    if (existingProvenanceId && existingReceipts && existingReceipts.length === activeEntries.length) {
      const storedProvenance = this.evidenceProvenance.getProvenance(existingProvenanceId);
      return {
        storedProvenance,
        receipts: structuredClone(existingReceipts),
      };
    }

    const leafHashes = activeEntries.map((entry) => this.computeTraceLeafHash(entry));
    const canonicalDigest = sha256Hex(
      stableStringify({
        batchId: batch.id,
        kind: batch.kind,
        previewHash: batch.previewHash,
        leafHashes,
      }),
    );

    const idemKey =
      options.idempotencyKey ??
      `imported-records:${batch.id}:${batch.previewHash}:${activeEntries.length}`;

    const storedProvenance = await this.evidenceProvenance.attestImportedEvidence(
      {
        evidenceType: batch.kind,
        batchId: batch.id,
        sourceName: batch.sourceName,
        sourceUri: options.sourceUri ?? null,
        contentSha256: batch.sourceSha256,
        canonicalDigest,
        leafHashes,
        signer,
        idempotencyKey: idemKey,
      },
      actor,
    );

    const { provenance } = storedProvenance;
    const receipts: ImportedRecordProvenanceReceipt[] = activeEntries.map((entry, idx) => ({
      provenanceId: provenance.provenanceId,
      batchId: batch.id,
      kind: batch.kind,
      recordKey: entry.key,
      rowIndex: entry.rowIndex,
      fingerprint: entry.fingerprint,
      leafHash: leafHashes[idx],
      merkleRoot: provenance.merkleRoot,
      merkleProof: generateEvidenceMerkleProof(leafHashes, idx),
      envelopeDigest: provenance.envelopeDigest,
      keyId: provenance.attestation.keyId,
      signerPublicKey: provenance.attestation.signerPublicKey,
      attestedBy: actor.id,
      attestedAt: provenance.importedAt,
      status: storedProvenance.status,
      revokedAt: storedProvenance.revokedAt,
      revocationReason: storedProvenance.revocationReason,
    }));

    this.batchToProvenanceId.set(batch.id, provenance.provenanceId);
    this.batchReceipts.set(batch.id, receipts);
    for (const receipt of receipts) {
      const history = this.receiptsByKey.get(receipt.recordKey) ?? [];
      const alreadyIndexed = history.some(
        (r) => r.provenanceId === receipt.provenanceId && r.rowIndex === receipt.rowIndex,
      );
      if (!alreadyIndexed) {
        history.push(receipt);
        this.receiptsByKey.set(receipt.recordKey, history);
      }
    }

    await this.recordAudit(
      batch.id,
      'import.record_provenance_attested',
      actor.id,
      null,
      {
        provenanceId: provenance.provenanceId,
        merkleRoot: provenance.merkleRoot,
        recordCount: receipts.length,
        keyId: provenance.attestation.keyId,
      },
    );

    return {
      storedProvenance,
      receipts: structuredClone(receipts),
    };
  }

  /**
   * Verify cryptographic provenance of an imported record by key (fail-closed).
   */
  verifyImportedRecord(
    recordKey: string,
    options: {
      provenanceId?: string;
      expectedEntry?: ImportTraceEntry;
      expectedLeafHash?: string;
      receiptOverride?: ImportedRecordProvenanceReceipt;
    } = {},
  ): ImportedRecordVerificationResult {
    const receipt =
      options.receiptOverride ??
      this.findReceipt(recordKey, options.provenanceId);

    if (!receipt) {
      return { ok: false, reasons: ['malformed_provenance'] };
    }

    const reasons: ProvenanceFailureCode[] = [];

    if (receipt.status === 'revoked') {
      reasons.push('revoked_provenance');
    }

    const expectedLeafHash =
      options.expectedLeafHash ??
      (options.expectedEntry ? this.computeTraceLeafHash(options.expectedEntry) : undefined);

    if (expectedLeafHash !== undefined && expectedLeafHash !== receipt.leafHash) {
      reasons.push('merkle_proof_invalid');
    }

    let stored: StoredEvidenceProvenance;
    try {
      stored = this.evidenceProvenance.getProvenance(receipt.provenanceId);
    } catch {
      return {
        ok: false,
        reasons: [...new Set([...reasons, 'malformed_provenance' as ProvenanceFailureCode])],
        receipt: structuredClone(receipt),
      };
    }

    const envelopeCheck = this.evidenceProvenance.verifyProvenance(stored.provenance, {
      expectedMerkleRoot: receipt.merkleRoot,
      itemProof: {
        leafHash: receipt.leafHash,
        proof: receipt.merkleProof,
      },
    });

    for (const reason of envelopeCheck.reasons) {
      if (!reasons.includes(reason)) {
        reasons.push(reason);
      }
    }

    if (
      !verifyEvidenceMerkleProof(
        expectedLeafHash ?? receipt.leafHash,
        receipt.merkleProof,
        stored.provenance.merkleRoot,
      ) &&
      !reasons.includes('merkle_proof_invalid')
    ) {
      reasons.push('merkle_proof_invalid');
    }

    return {
      ok: reasons.length === 0,
      reasons,
      receipt: structuredClone(receipt),
    };
  }

  /**
   * Rollback / recovery path: revokes the provenance envelope and marks all
   * per-record receipts for `batchId` as revoked (append-only; forensic history preserved).
   */
  async rollbackBatchProvenance(
    batchId: string,
    reason: string,
    actor: ProvenanceActor,
  ): Promise<BatchProvenanceAttestationResult> {
    this.assertAdmin(actor);
    const provenanceId = this.batchToProvenanceId.get(batchId);
    const receipts = this.batchReceipts.get(batchId);
    if (!provenanceId || !receipts) {
      throw new NotFoundException(`No provenance attestation found for batch ${batchId}`);
    }

    const storedProvenance = await this.evidenceProvenance.revokeProvenance(
      provenanceId,
      reason || 'batch rolled back',
      actor,
    );

    const revokedAt = storedProvenance.revokedAt ?? new Date(this.now()).toISOString();
    const revocationReason = storedProvenance.revocationReason ?? reason;
    for (const receipt of receipts) {
      receipt.status = 'revoked';
      receipt.revokedAt = revokedAt;
      receipt.revocationReason = revocationReason;
    }

    await this.recordAudit(
      batchId,
      'import.record_provenance_revoked',
      actor.id,
      { status: 'active' },
      { provenanceId, status: 'revoked', reason: revocationReason, revokedAt },
    );

    return {
      storedProvenance,
      receipts: structuredClone(receipts),
    };
  }

  getBatchReceipts(batchId: string): ImportedRecordProvenanceReceipt[] {
    const receipts = this.batchReceipts.get(batchId);
    if (!receipts) {
      throw new NotFoundException(`No provenance receipts found for batch ${batchId}`);
    }
    return structuredClone(receipts);
  }

  getRecordReceipts(recordKey: string): ImportedRecordProvenanceReceipt[] {
    return structuredClone(this.receiptsByKey.get(recordKey) ?? []);
  }

  private findReceipt(
    recordKey: string,
    provenanceId?: string,
  ): ImportedRecordProvenanceReceipt | undefined {
    const list = this.receiptsByKey.get(recordKey) ?? [];
    if (provenanceId) {
      return list.find((r) => r.provenanceId === provenanceId);
    }
    return list[list.length - 1];
  }

  private assertAdmin(actor: ProvenanceActor): void {
    const isAdmin =
      Boolean(actor?.id) &&
      Array.isArray(actor.roles) &&
      actor.roles.some((r) => r.toUpperCase() === 'ADMIN');
    if (!isAdmin) {
      throw new ForbiddenException(
        `Actor ${actor?.id || '<anonymous>'} is not authorized for imported record provenance`,
      );
    }
  }

  private async recordAudit(
    batchId: string,
    action: string,
    actor: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
  ): Promise<void> {
    if (!this.audit) return;
    try {
      await this.audit.record({
        entityType: 'import_record_provenance',
        entityId: batchId,
        action,
        actor,
        before,
        after,
      });
    } catch (error) {
      this.logger.warn(
        `audit write for imported record provenance ${batchId} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}
