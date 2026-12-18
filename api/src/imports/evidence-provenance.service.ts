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
import { ImportBatch } from './import.interface';
import {
  EvidenceType,
  ImportedEvidenceProvenance,
  MerkleProofStep,
  ProvenanceSigner,
  ProvenanceVerificationResult,
  computeProvenanceKeyId,
  generateEvidenceMerkleProof,
  resolveSignerPublicKey,
  sha256Hex,
  signImportedEvidenceProvenance,
  verifyImportedEvidenceProvenance,
} from './evidence-provenance';

/** Maximum retained provenance envelopes in memory (O(1) bounded FIFO eviction). */
export const MAX_PROVENANCE_RECORDS = 1_000;

export interface ProvenanceActor {
  readonly id: string;
  readonly roles: readonly string[];
}

export interface TrustedSignerRecord {
  publicKey: string;
  keyId: string;
  label: string;
  registeredBy: string;
  registeredAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  revocationReason: string | null;
}

export interface StoredEvidenceProvenance {
  provenance: ImportedEvidenceProvenance;
  idempotencyKey: string | null;
  status: 'active' | 'revoked';
  revokedAt: string | null;
  revokedBy: string | null;
  revocationReason: string | null;
}

export interface AttestEvidenceRequest {
  evidenceType: EvidenceType;
  batchId?: string | null;
  sourceName?: string | null;
  sourceUri?: string | null;
  contentSha256: string;
  canonicalDigest?: string;
  leafHashes: readonly string[];
  signer: ProvenanceSigner;
  idempotencyKey?: string;
}

/**
 * Manages cryptographic provenance attestations, trusted signer lifecycle,
 * idempotent retries, and rollback revocations for imported evidence (#701).
 *
 * Security & operational properties:
 *  - Authorization: all mutating operations require an authenticated admin.
 *  - Retry safety: duplicate attestations sharing an `idempotencyKey` return
 *    the exact original signed envelope without advancing the hash chain.
 *  - Rollback/recovery: `revokeProvenance` transitions a provenance record to
 *    `revoked` (append-only; forensic history is never deleted) and causes
 *    subsequent verifications to fail closed with `revoked_provenance`.
 *  - Complexity: O(1) map lookups for signers, records, idempotency keys, and
 *    chain heads; O(n) Merkle root generation over leaf hashes.
 */
@Injectable()
export class EvidenceProvenanceService {
  private readonly logger = new Logger(EvidenceProvenanceService.name);
  private readonly signers = new Map<string, TrustedSignerRecord>();
  private readonly records = new Map<string, StoredEvidenceProvenance>();
  private readonly byIdempotencyKey = new Map<string, string>();
  private readonly chainHeads = new Map<EvidenceType, string>();

  /** Replaceable clock for deterministic tests. */
  now: () => number = Date.now;

  constructor(@Optional() private readonly audit?: AuditService) {}

  registerTrustedSigner(
    publicKey: string,
    label: string,
    actor: ProvenanceActor,
  ): TrustedSignerRecord {
    this.assertAdmin(actor);
    if (!publicKey || !label) {
      throw new BadRequestException('publicKey and label are required');
    }
    const existing = this.signers.get(publicKey);
    if (existing && !existing.revokedAt) {
      // Idempotent retry of signer registration.
      return { ...existing };
    }
    const record: TrustedSignerRecord = {
      publicKey,
      keyId: computeProvenanceKeyId(publicKey),
      label,
      registeredBy: actor.id,
      registeredAt: new Date(this.now()).toISOString(),
      revokedAt: null,
      revokedBy: null,
      revocationReason: null,
    };
    this.signers.set(publicKey, record);
    void this.recordAudit('evidence_signer', record.keyId, 'evidence.signer_registered', actor.id, null, {
      keyId: record.keyId,
      label: record.label,
    });
    return { ...record };
  }

  revokeTrustedSigner(
    publicKey: string,
    reason: string,
    actor: ProvenanceActor,
  ): TrustedSignerRecord {
    this.assertAdmin(actor);
    const existing = this.signers.get(publicKey);
    if (!existing) {
      throw new NotFoundException('Trusted signer not found');
    }
    if (existing.revokedAt) {
      // Idempotent retry of signer revocation.
      return { ...existing };
    }
    existing.revokedAt = new Date(this.now()).toISOString();
    existing.revokedBy = actor.id;
    existing.revocationReason = reason || 'revoked by admin';
    void this.recordAudit(
      'evidence_signer',
      existing.keyId,
      'evidence.signer_revoked',
      actor.id,
      { revokedAt: null },
      { keyId: existing.keyId, revokedAt: existing.revokedAt, reason: existing.revocationReason },
    );
    return { ...existing };
  }

  listTrustedSigners(): TrustedSignerRecord[] {
    return [...this.signers.values()].map((s) => ({ ...s }));
  }

  /**
   * Cryptographically attests imported evidence. Admin-only and idempotent by
   * `idempotencyKey`. Fails closed if the signer is not registered or is revoked.
   */
  async attestImportedEvidence(
    request: AttestEvidenceRequest,
    actor: ProvenanceActor,
  ): Promise<StoredEvidenceProvenance> {
    this.assertAdmin(actor);

    const idemKey =
      request.idempotencyKey ??
      (request.batchId ? `${request.evidenceType}:${request.batchId}:${request.contentSha256}` : undefined);

    if (idemKey) {
      const existingId = this.byIdempotencyKey.get(idemKey);
      if (existingId) {
        const existing = this.records.get(existingId);
        if (existing) {
          return structuredClone(existing);
        }
      }
    }

    // Validate signer trust in O(1) BEFORE doing O(n) Merkle hashing & signing.
    let expectedSignerPublicKey: string;
    try {
      expectedSignerPublicKey = resolveSignerPublicKey(request.signer);
    } catch (error) {
      throw new BadRequestException(
        `Invalid evidence signer key: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const signerRecord = this.signers.get(expectedSignerPublicKey);
    if (!signerRecord || signerRecord.revokedAt !== null) {
      throw new ForbiddenException('Signer key is not registered as an active trusted evidence signer');
    }

    const nowIso = new Date(this.now()).toISOString();
    const canonicalDigest =
      request.canonicalDigest ?? sha256Hex(stableStringify({ leaves: request.leafHashes }));
    const previousProvenanceHash = this.chainHeads.get(request.evidenceType) ?? null;

    let provenance: ImportedEvidenceProvenance;
    try {
      provenance = signImportedEvidenceProvenance(
        {
          batchId: request.batchId ?? null,
          evidenceType: request.evidenceType,
          sourceName: request.sourceName ?? null,
          sourceUri: request.sourceUri ?? null,
          contentSha256: request.contentSha256,
          canonicalDigest,
          leafHashes: request.leafHashes,
          importedBy: actor.id,
          importedAt: nowIso,
          previousProvenanceHash,
          signedAt: nowIso,
        },
        request.signer,
      );
    } catch (error) {
      throw new BadRequestException(
        `Failed to sign imported evidence provenance: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    this.evictIfFull();

    const stored: StoredEvidenceProvenance = {
      provenance,
      idempotencyKey: idemKey ?? null,
      status: 'active',
      revokedAt: null,
      revokedBy: null,
      revocationReason: null,
    };

    this.records.set(provenance.provenanceId, stored);
    if (idemKey) {
      this.byIdempotencyKey.set(idemKey, provenance.provenanceId);
    }
    this.chainHeads.set(request.evidenceType, provenance.envelopeDigest);

    await this.recordAudit(
      'evidence_provenance',
      provenance.provenanceId,
      'evidence.provenance_attested',
      actor.id,
      null,
      {
        batchId: provenance.batchId,
        evidenceType: provenance.evidenceType,
        contentSha256: provenance.contentSha256,
        merkleRoot: provenance.merkleRoot,
        envelopeDigest: provenance.envelopeDigest,
        keyId: provenance.attestation.keyId,
      },
    );

    return structuredClone(stored);
  }

  /**
   * Convenience bridge for `ImportPipelineService` batches: binds the batch's
   * exact `sourceSha256` and accepted/all row fingerprints into a signed
   * provenance envelope without altering `ImportBatch`'s wire contract.
   */
  async attestImportBatch(
    batch: ImportBatch,
    signer: ProvenanceSigner,
    actor: ProvenanceActor,
    options: { sourceUri?: string | null; idempotencyKey?: string } = {},
  ): Promise<StoredEvidenceProvenance> {
    const leafHashes = batch.rows.map((r) => r.fingerprint);
    const canonicalDigest = sha256Hex(
      stableStringify({
        batchId: batch.id,
        kind: batch.kind,
        previewHash: batch.previewHash,
        rows: batch.rows.map((r) => [r.index, r.fingerprint, r.verdict, r.action]),
      }),
    );

    return this.attestImportedEvidence(
      {
        evidenceType: batch.kind,
        batchId: batch.id,
        sourceName: batch.sourceName,
        sourceUri: options.sourceUri ?? null,
        contentSha256: batch.sourceSha256,
        canonicalDigest,
        leafHashes,
        signer,
        idempotencyKey: options.idempotencyKey ?? `batch:${batch.id}:${batch.previewHash}`,
      },
      actor,
    );
  }

  /**
   * Builds a Merkle inclusion proof for row `index` in a batch's leaf hashes.
   */
  buildItemInclusionProof(leafHashes: readonly string[], index: number): MerkleProofStep[] {
    return generateEvidenceMerkleProof(leafHashes, index);
  }

  /**
   * Verifies a provenance envelope against cryptographic invariants, active
   * trusted signers, revoked signers, and provenance revocation status.
   */
  verifyProvenance(
    provenance: ImportedEvidenceProvenance,
    options: {
      expectedContentSha256?: string;
      expectedMerkleRoot?: string;
      expectedPreviousHash?: string | null;
      itemProof?: { leafHash: string; proof: readonly MerkleProofStep[] };
    } = {},
  ): ProvenanceVerificationResult {
    const trustedSigners = new Set<string>();
    const revokedSigners = new Set<string>();
    for (const signer of this.signers.values()) {
      if (signer.revokedAt) revokedSigners.add(signer.publicKey);
      else trustedSigners.add(signer.publicKey);
    }

    const result = verifyImportedEvidenceProvenance(provenance, {
      ...options,
      trustedSigners,
      revokedSigners,
    });

    const stored = this.records.get(provenance?.provenanceId);
    if (stored && stored.status === 'revoked') {
      return {
        ok: false,
        reasons: result.reasons.includes('revoked_provenance')
          ? result.reasons
          : [...result.reasons, 'revoked_provenance'],
      };
    }

    return result;
  }

  /**
   * Rollback / recovery path: marks a provenance record revoked (for example
   * when the backing import batch is rolled back or source evidence is
   * discredited). Admin-only and idempotent on retry.
   */
  async revokeProvenance(
    provenanceId: string,
    reason: string,
    actor: ProvenanceActor,
  ): Promise<StoredEvidenceProvenance> {
    this.assertAdmin(actor);
    const stored = this.records.get(provenanceId);
    if (!stored) {
      throw new NotFoundException(`Evidence provenance ${provenanceId} not found`);
    }
    if (stored.status === 'revoked') {
      return structuredClone(stored);
    }
    stored.status = 'revoked';
    stored.revokedAt = new Date(this.now()).toISOString();
    stored.revokedBy = actor.id;
    stored.revocationReason = reason || 'revoked on rollback';

    await this.recordAudit(
      'evidence_provenance',
      provenanceId,
      'evidence.provenance_revoked',
      actor.id,
      { status: 'active' },
      { status: 'revoked', reason: stored.revocationReason, revokedAt: stored.revokedAt },
    );

    return structuredClone(stored);
  }

  getProvenance(provenanceId: string): StoredEvidenceProvenance {
    const stored = this.records.get(provenanceId);
    if (!stored) {
      throw new NotFoundException(`Evidence provenance ${provenanceId} not found`);
    }
    return structuredClone(stored);
  }

  getChainHead(evidenceType: EvidenceType): string | null {
    return this.chainHeads.get(evidenceType) ?? null;
  }

  private assertAdmin(actor: ProvenanceActor): void {
    const isAdmin =
      Boolean(actor?.id) &&
      Array.isArray(actor.roles) &&
      actor.roles.some((r) => r.toUpperCase() === 'ADMIN');
    if (!isAdmin) {
      throw new ForbiddenException(
        `Actor ${actor?.id || '<anonymous>'} is not authorized for evidence provenance operations`,
      );
    }
  }

  private evictIfFull(): void {
    if (this.records.size < MAX_PROVENANCE_RECORDS) return;
    // Map iterates in insertion order -> O(1) oldest eviction.
    const oldestKey = this.records.keys().next().value;
    if (oldestKey) {
      const victim = this.records.get(oldestKey);
      this.records.delete(oldestKey);
      if (victim?.idempotencyKey) {
        this.byIdempotencyKey.delete(victim.idempotencyKey);
      }
    }
  }

  private async recordAudit(
    entityType: string,
    entityId: string,
    action: string,
    actor: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
  ): Promise<void> {
    if (!this.audit) return;
    try {
      await this.audit.record({ entityType, entityId, action, actor, before, after });
    } catch (error) {
      this.logger.warn(
        `audit write for ${entityType}:${entityId} (${action}) failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
