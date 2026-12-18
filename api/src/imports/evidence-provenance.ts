import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign,
  timingSafeEqual,
  verify,
} from 'crypto';
import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { stableStringify } from '../audit/audit.canonical';

/**
 * Cryptographic provenance for imported evidence (#701).
 *
 * Produces tamper-evident, domain-separated, Ed25519-signed provenance
 * envelopes binding raw imported payloads, canonical row/item digests,
 * RFC 6962-style SHA-256 Merkle roots, operator identity, and optional
 * hash-chain lineage (`previousProvenanceHash`).
 *
 * Supports both:
 *  - `ed25519-spki`: PKCS#8 / SPKI PEM keys (matching `audit.receipt.ts`)
 *  - `stellar-ed25519`: Native Stellar `S...` / `G...` StrKey Ed25519 keypairs
 *
 * Complexity:
 *  - Merkle tree build & root: O(n) time, O(n) space
 *  - Merkle inclusion proof verification: O(log n) time, O(1) space
 *  - Envelope canonicalization & signing/verification: O(m) time/space where m is statement size
 */

export const EVIDENCE_PROVENANCE_SCHEMA_VERSION = 1;

/** Domain separator prevents cross-protocol replay (including against Stellar tx signatures). */
export const EVIDENCE_PROVENANCE_DOMAIN = 'verdant-imported-evidence-provenance:v1\n';

const MERKLE_LEAF_PREFIX = Buffer.from([0x00]);
const MERKLE_NODE_PREFIX = Buffer.from([0x01]);
const ED25519_SIGNATURE_BYTES = 64;
const HEX_SHA256_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export type EvidenceType =
  | 'kyc_attestation'
  | 'oracle_report'
  | 'project_document'
  | 'external_audit';

export type ProvenanceSignatureAlgorithm = 'ed25519-spki' | 'stellar-ed25519';

export type ProvenanceSigner =
  | {
      algorithm: 'ed25519-spki';
      /** PKCS#8 PEM private key. */
      privateKey: string;
      /** Optional SPKI PEM public key (derived from privateKey if omitted). */
      publicKey?: string;
    }
  | {
      algorithm: 'stellar-ed25519';
      /** Stellar Ed25519 secret seed (`S...`). */
      secretSeed: string;
    };

export interface ProvenanceStatement {
  schemaVersion: number;
  provenanceId: string;
  batchId: string | null;
  evidenceType: EvidenceType;
  sourceName: string | null;
  sourceUri: string | null;
  /** SHA-256 hex digest of exact raw imported payload bytes. */
  contentSha256: string;
  /** SHA-256 hex digest of canonicalized normalized evidence items. */
  canonicalDigest: string;
  /** RFC 6962 domain-separated SHA-256 Merkle root over leaf fingerprints. */
  merkleRoot: string;
  itemCount: number;
  importedBy: string;
  importedAt: string;
  /** Optional hash-chain link to the prior provenance envelopeDigest. */
  previousProvenanceHash: string | null;
}

export interface ProvenanceAttestation {
  algorithm: ProvenanceSignatureAlgorithm;
  signerPublicKey: string;
  /** Deterministic 16-hex-char SHA-256 thumbprint of `signerPublicKey`. */
  keyId: string;
  /** Base64 Ed25519 signature over domain-separated canonical bytes. */
  signature: string;
  signedAt: string;
}

export interface ImportedEvidenceProvenance extends ProvenanceStatement {
  /** SHA-256 hex digest over the canonical ProvenanceStatement. */
  envelopeDigest: string;
  attestation: ProvenanceAttestation;
}

export interface MerkleProofStep {
  sibling: string;
  position: 'left' | 'right';
}

export type ProvenanceFailureCode =
  | 'unsupported_version'
  | 'malformed_provenance'
  | 'envelope_digest_mismatch'
  | 'content_hash_mismatch'
  | 'merkle_root_mismatch'
  | 'chain_link_mismatch'
  | 'key_id_mismatch'
  | 'untrusted_signer'
  | 'revoked_signer'
  | 'revoked_provenance'
  | 'signature_mismatch'
  | 'merkle_proof_invalid';

export interface ProvenanceVerificationResult {
  ok: boolean;
  reasons: ProvenanceFailureCode[];
}

export interface VerifyProvenanceOptions {
  /** If provided, asserts `provenance.contentSha256` matches SHA-256 of raw content (or exact hex digest). */
  expectedContentSha256?: string;
  /** If provided, asserts `provenance.merkleRoot` matches the expected Merkle root. */
  expectedMerkleRoot?: string;
  /** If provided, asserts `provenance.previousProvenanceHash` equals this value. */
  expectedPreviousHash?: string | null;
  /** Allowlist of trusted signer public keys (SPKI PEM or Stellar `G...`). */
  trustedSigners?: ReadonlySet<string> | readonly string[];
  /** Denylist of revoked signer public keys. */
  revokedSigners?: ReadonlySet<string> | readonly string[];
  /** Optional item-level Merkle inclusion proof check. */
  itemProof?: { leafHash: string; proof: readonly MerkleProofStep[] };
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** Deterministic 16-hex-char thumbprint for key rotation & lookup. O(1) time/space. */
export function computeProvenanceKeyId(publicKey: string): string {
  return sha256Hex(publicKey).slice(0, 16);
}

/** Generates an ephemeral Ed25519 SPKI/PKCS#8 PEM keypair for signing/testing. */
export function generateProvenanceKeyPair(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKey: pair.publicKey, privateKey: pair.privateKey };
}

function hashLeaf(leaf: string): Buffer {
  return createHash('sha256').update(MERKLE_LEAF_PREFIX).update(leaf, 'utf8').digest();
}

function hashNode(left: Buffer, right: Buffer): Buffer {
  return createHash('sha256').update(MERKLE_NODE_PREFIX).update(left).update(right).digest();
}

/** Largest power of 2 strictly less than `n` (for n >= 2), per RFC 6962 §2.1. */
function largestPowerOfTwoLessThan(n: number): number {
  let k = 1;
  while ((k << 1) < n) k <<= 1;
  return k;
}

function mthRange(hashedLeaves: readonly Buffer[], start: number, end: number): Buffer {
  const len = end - start;
  if (len === 1) return hashedLeaves[start];
  const k = largestPowerOfTwoLessThan(len);
  const left = mthRange(hashedLeaves, start, start + k);
  const right = mthRange(hashedLeaves, start + k, end);
  return hashNode(left, right);
}

/**
 * Computes an exact RFC 6962 §2.1 Merkle Tree Hash (MTH) over `leafHashes`:
 *   - MTH([])        = SHA-256("")
 *   - MTH([d])       = SHA-256(0x00 || d)
 *   - MTH(D[0..n])   = SHA-256(0x01 || MTH(D[0..k]) || MTH(D[k..n]))
 *                      where k is the largest power of 2 strictly less than n.
 *
 * Unlike Bitcoin's odd-node duplication (CVE-2012-2459), this strictly commits
 * to exact leaf count and order so [A, B, C] and [A, B, C, C] never collide.
 *
 * Time: O(n), Space: O(n) leaf buffers + O(log n) recursion stack.
 */
export function computeEvidenceMerkleRoot(leafHashes: readonly string[]): string {
  if (leafHashes.length === 0) {
    return createHash('sha256').update('').digest('hex');
  }
  const hashedLeaves = leafHashes.map(hashLeaf);
  return mthRange(hashedLeaves, 0, hashedLeaves.length).toString('hex');
}

/**
 * Generates an exact RFC 6962 §2.1.1 Merkle audit (inclusion) proof for
 * `leafHashes[index]`.
 *
 * Time: O(n), Space: O(n) transient, O(log n) returned proof steps.
 */
export function generateEvidenceMerkleProof(
  leafHashes: readonly string[],
  index: number,
): MerkleProofStep[] {
  if (!Number.isInteger(index) || index < 0 || index >= leafHashes.length) {
    throw new RangeError(`merkle leaf index ${index} out of bounds for ${leafHashes.length} leaves`);
  }
  const hashedLeaves = leafHashes.map(hashLeaf);
  const proof: MerkleProofStep[] = [];

  const buildPath = (m: number, start: number, end: number): void => {
    const len = end - start;
    if (len <= 1) return;
    const k = largestPowerOfTwoLessThan(len);
    if (m < k) {
      buildPath(m, start, start + k);
      proof.push({
        sibling: mthRange(hashedLeaves, start + k, end).toString('hex'),
        position: 'right',
      });
    } else {
      buildPath(m - k, start + k, end);
      proof.push({
        sibling: mthRange(hashedLeaves, start, start + k).toString('hex'),
        position: 'left',
      });
    }
  };

  buildPath(index, 0, hashedLeaves.length);
  return proof;
}

/**
 * Verifies a Merkle inclusion proof in O(log n) time and O(1) auxiliary space.
 */
export function verifyEvidenceMerkleProof(
  leafHash: string,
  proof: readonly MerkleProofStep[],
  expectedRoot: string,
): boolean {
  if (!HEX_SHA256_RE.test(expectedRoot)) return false;
  let current = hashLeaf(leafHash);
  for (const step of proof) {
    if (!HEX_SHA256_RE.test(step.sibling)) return false;
    const siblingBuf = Buffer.from(step.sibling, 'hex');
    current = step.position === 'left' ? hashNode(siblingBuf, current) : hashNode(current, siblingBuf);
  }
  return constantTimeEqualHex(current.toString('hex'), expectedRoot);
}

function extractStatement(input: ProvenanceStatement): ProvenanceStatement {
  return {
    schemaVersion: input.schemaVersion,
    provenanceId: input.provenanceId,
    batchId: input.batchId,
    evidenceType: input.evidenceType,
    sourceName: input.sourceName,
    sourceUri: input.sourceUri,
    contentSha256: input.contentSha256,
    canonicalDigest: input.canonicalDigest,
    merkleRoot: input.merkleRoot,
    itemCount: input.itemCount,
    importedBy: input.importedBy,
    importedAt: input.importedAt,
    previousProvenanceHash: input.previousProvenanceHash,
  };
}

/** Canonical digest over the unsigned provenance statement. */
export function computeEnvelopeDigest(statement: ProvenanceStatement): string {
  return sha256Hex(stableStringify(extractStatement(statement)));
}

/** Domain-separated bytes actually signed by Ed25519. */
export function provenanceSigningBytes(
  statement: ProvenanceStatement,
  envelopeDigest: string,
  signedAt: string,
  algorithm: ProvenanceSignatureAlgorithm,
): Buffer {
  const payload = stableStringify({
    statement: extractStatement(statement),
    envelopeDigest,
    signedAt,
    algorithm,
  });
  return Buffer.from(EVIDENCE_PROVENANCE_DOMAIN + payload, 'utf8');
}

export interface SignEvidenceInput {
  provenanceId?: string;
  batchId?: string | null;
  evidenceType: EvidenceType;
  sourceName?: string | null;
  sourceUri?: string | null;
  contentSha256: string;
  canonicalDigest: string;
  leafHashes: readonly string[];
  importedBy: string;
  importedAt?: string;
  previousProvenanceHash?: string | null;
  signedAt?: string;
}

/** Derives the public key string for a signer in O(1) time without signing. */
export function resolveSignerPublicKey(signer: ProvenanceSigner): string {
  if (signer.algorithm === 'stellar-ed25519') {
    return Keypair.fromSecret(signer.secretSeed).publicKey();
  }
  return (
    signer.publicKey ??
    createPublicKey(signer.privateKey).export({ type: 'spki', format: 'pem' }).toString()
  );
}

/**
 * Builds and signs a cryptographic provenance envelope for imported evidence.
 */
export function signImportedEvidenceProvenance(
  input: SignEvidenceInput,
  signer: ProvenanceSigner,
): ImportedEvidenceProvenance {
  if (!HEX_SHA256_RE.test(input.contentSha256)) {
    throw new Error('contentSha256 must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!HEX_SHA256_RE.test(input.canonicalDigest)) {
    throw new Error('canonicalDigest must be a 64-character lowercase hex SHA-256 digest');
  }
  if (!input.importedBy) {
    throw new Error('importedBy is required');
  }

  const nowIso = new Date().toISOString();
  const statement: ProvenanceStatement = {
    schemaVersion: EVIDENCE_PROVENANCE_SCHEMA_VERSION,
    provenanceId: input.provenanceId ?? randomUUID(),
    batchId: input.batchId ?? null,
    evidenceType: input.evidenceType,
    sourceName: input.sourceName ?? null,
    sourceUri: input.sourceUri ?? null,
    contentSha256: input.contentSha256,
    canonicalDigest: input.canonicalDigest,
    merkleRoot: computeEvidenceMerkleRoot(input.leafHashes),
    itemCount: input.leafHashes.length,
    importedBy: input.importedBy,
    importedAt: input.importedAt ?? nowIso,
    previousProvenanceHash: input.previousProvenanceHash ?? null,
  };

  const envelopeDigest = computeEnvelopeDigest(statement);
  const signedAt = input.signedAt ?? statement.importedAt;
  const message = provenanceSigningBytes(statement, envelopeDigest, signedAt, signer.algorithm);

  let signerPublicKey: string;
  let signature: string;

  if (signer.algorithm === 'stellar-ed25519') {
    const keypair = Keypair.fromSecret(signer.secretSeed);
    signerPublicKey = keypair.publicKey();
    signature = keypair.sign(message).toString('base64');
  } else {
    signerPublicKey =
      signer.publicKey ??
      createPublicKey(signer.privateKey).export({ type: 'spki', format: 'pem' }).toString();
    // Ed25519 is a fixed-digest algorithm: Node/OpenSSL requires a null digest.
    signature = sign(null, message, signer.privateKey).toString('base64');
  }

  return {
    ...statement,
    envelopeDigest,
    attestation: {
      algorithm: signer.algorithm,
      signerPublicKey,
      keyId: computeProvenanceKeyId(signerPublicKey),
      signature,
      signedAt,
    },
  };
}

function containsKey(collection: ReadonlySet<string> | readonly string[], key: string): boolean {
  return collection instanceof Set ? collection.has(key) : (collection as readonly string[]).includes(key);
}

/**
 * Offline, fail-closed cryptographic verifier for an imported evidence
 * provenance envelope. Checks schema, canonical digest, content/Merkle/chain
 * bindings, signer trust/revocation lists, and Ed25519 signature validity.
 */
export function verifyImportedEvidenceProvenance(
  provenance: ImportedEvidenceProvenance,
  options: VerifyProvenanceOptions = {},
): ProvenanceVerificationResult {
  const reasons: ProvenanceFailureCode[] = [];

  if (!provenance || typeof provenance !== 'object') {
    return { ok: false, reasons: ['malformed_provenance'] };
  }
  if (provenance.schemaVersion !== EVIDENCE_PROVENANCE_SCHEMA_VERSION) {
    reasons.push('unsupported_version');
  }
  if (
    !provenance.attestation ||
    !provenance.attestation.signerPublicKey ||
    !provenance.attestation.signature ||
    !BASE64_RE.test(provenance.attestation.signature) ||
    !HEX_SHA256_RE.test(provenance.envelopeDigest ?? '') ||
    !HEX_SHA256_RE.test(provenance.contentSha256 ?? '') ||
    !HEX_SHA256_RE.test(provenance.merkleRoot ?? '')
  ) {
    reasons.push('malformed_provenance');
    return { ok: false, reasons };
  }

  const expectedEnvelopeDigest = computeEnvelopeDigest(provenance);
  if (!constantTimeEqualHex(provenance.envelopeDigest, expectedEnvelopeDigest)) {
    reasons.push('envelope_digest_mismatch');
  }

  if (
    options.expectedContentSha256 !== undefined &&
    !constantTimeEqualHex(provenance.contentSha256, options.expectedContentSha256)
  ) {
    reasons.push('content_hash_mismatch');
  }

  if (
    options.expectedMerkleRoot !== undefined &&
    !constantTimeEqualHex(provenance.merkleRoot, options.expectedMerkleRoot)
  ) {
    reasons.push('merkle_root_mismatch');
  }

  if (
    options.expectedPreviousHash !== undefined &&
    provenance.previousProvenanceHash !== options.expectedPreviousHash
  ) {
    reasons.push('chain_link_mismatch');
  }

  const { algorithm, signerPublicKey, keyId, signature, signedAt } = provenance.attestation;
  if (keyId !== computeProvenanceKeyId(signerPublicKey)) {
    reasons.push('key_id_mismatch');
  }

  if (options.revokedSigners && containsKey(options.revokedSigners, signerPublicKey)) {
    reasons.push('revoked_signer');
  }
  if (options.trustedSigners && !containsKey(options.trustedSigners, signerPublicKey)) {
    reasons.push('untrusted_signer');
  }

  const message = provenanceSigningBytes(provenance, provenance.envelopeDigest, signedAt, algorithm);
  const sigBytes = Buffer.from(signature, 'base64');
  if (sigBytes.length !== ED25519_SIGNATURE_BYTES) {
    reasons.push('malformed_provenance');
    return { ok: false, reasons };
  }

  let signatureValid = false;
  try {
    if (algorithm === 'stellar-ed25519') {
      if (!StrKey.isValidEd25519PublicKey(signerPublicKey)) {
        reasons.push('malformed_provenance');
      } else {
        signatureValid = Keypair.fromPublicKey(signerPublicKey).verify(message, sigBytes);
      }
    } else if (algorithm === 'ed25519-spki') {
      signatureValid = verify(null, message, signerPublicKey, sigBytes);
    } else {
      reasons.push('malformed_provenance');
    }
  } catch {
    reasons.push('malformed_provenance');
  }

  if (!signatureValid && !reasons.includes('malformed_provenance')) {
    reasons.push('signature_mismatch');
  }

  if (options.itemProof) {
    const proofOk = verifyEvidenceMerkleProof(
      options.itemProof.leafHash,
      options.itemProof.proof,
      provenance.merkleRoot,
    );
    if (!proofOk) {
      reasons.push('merkle_proof_invalid');
    }
  }

  return { ok: reasons.length === 0, reasons };
}
