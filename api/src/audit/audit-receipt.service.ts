import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { AuditService } from './audit.service';
import { AuditRecord } from './audit.interface';
import { AuditWrite } from './classes/audit.classes';
import { stableStringify } from './audit.canonical';
import {
  AuditReceiptKeyPair,
  AuditReceiptVerification,
  SignedAuditReceipt,
  auditReceiptPublicKey,
  computeAuditReceiptKeyId,
  generateAuditReceiptKeyPair,
  signAuditReceipt,
  verifyAuditReceipt,
} from './audit.receipt';

/** Roles allowed to request a signed receipt for a privileged action. */
export const PRIVILEGED_AUDIT_ROLES = ['admin', 'auditor'] as const;
export type PrivilegedAuditRole = (typeof PRIVILEGED_AUDIT_ROLES)[number];

export interface AuditReceiptIssueResult {
  record: AuditRecord;
  receipt: SignedAuditReceipt;
}

export type AuditKeyStatus = 'active' | 'retired' | 'revoked';

export interface TrustedAuditKeyEntry {
  keyId: string;
  publicKey: string;
  status: AuditKeyStatus;
  activatedAt: string;
  retiredAt?: string;
  revokedAt?: string;
}

export interface RecordPrivilegedActionOptions {
  actorRoles?: readonly string[];
  /** Optional idempotency key preventing duplicate audit writes on retry. */
  idempotencyKey?: string;
  /** Retry attempts for transient audit store errors (not validation failures). Default 2. */
  maxAttempts?: number;
  /** Exponential backoff base in ms between retries. Default 10. */
  retryBackoffMs?: number;
}

const MAX_STORED_RECEIPTS = 10_000;
const MAX_TRUSTED_KEYS = 32;

function computeWriteDigest(write: AuditWrite): string {
  return createHash('sha256')
    .update(
      stableStringify({
        entityType: write.entityType,
        entityId: write.entityId,
        action: write.action,
        actor: write.actor,
        reason: write.reason ?? null,
        before: write.before ?? null,
        after: write.after ?? null,
      }),
    )
    .digest('hex');
}

/**
 * Issues and verifies signed audit receipts for privileged/admin changes (#260 & #716).
 *
 * Additive to `AuditService`: the underlying hash chain and `AuditRecord` shape
 * are untouched. A receipt is a separate, Ed25519-signed object bound to one
 * audit entry. Supports:
 *  - Deterministic Key ID (`keyId`) and zero-downtime key rotation with retired
 *    key verification and admin-only rollback/revocation
 *  - Bounded O(1) idempotency store preventing duplicate audit entries on retries
 *  - Bounded retry with exponential backoff for transient persistence errors
 *  - Strict role-based authorization checks
 */
@Injectable()
export class AuditReceiptService {
  private readonly logger = new Logger(AuditReceiptService.name);
  private signer: AuditReceiptKeyPair;
  private activeKeyId: string;
  private previousSigner?: AuditReceiptKeyPair;
  private readonly keyRegistry = new Map<string, TrustedAuditKeyEntry>();
  private readonly receiptsByRecordId = new Map<string, AuditReceiptIssueResult>();
  private readonly receiptsByIdempotencyKey = new Map<
    string,
    { payloadDigest: string; result: AuditReceiptIssueResult }
  >();

  constructor(private readonly audit: AuditService) {
    const configured = process.env.AUDIT_RECEIPT_SIGNING_KEY;
    if (configured) {
      const privateKey = configured.replace(/\\n/g, '\n');
      try {
        this.signer = { privateKey, publicKey: auditReceiptPublicKey(privateKey) };
      } catch {
        // Fail closed: a misconfigured key must not silently become an
        // ephemeral one, which would make issued receipts unverifiable later.
        throw new Error('AUDIT_RECEIPT_SIGNING_KEY is not a valid PKCS#8 Ed25519 private key');
      }
    } else {
      this.signer = generateAuditReceiptKeyPair();
      this.logger.warn(
        'AUDIT_RECEIPT_SIGNING_KEY is not set; using an ephemeral audit receipt key. ' +
        'Receipts will not verify after a restart — configure a stable key in production.',
      );
    }

    this.activeKeyId = computeAuditReceiptKeyId(this.signer.publicKey);
    this.keyRegistry.set(this.activeKeyId, {
      keyId: this.activeKeyId,
      publicKey: this.signer.publicKey,
      status: 'active',
      activatedAt: new Date().toISOString(),
    });
  }

  /** SPKI PEM of the key used to sign new receipts. Publish for verifiers. */
  get publicKey(): string {
    return this.signer.publicKey;
  }

  /** Deterministic 16-hex-char Key ID of the currently active signing key. */
  get keyId(): string {
    return this.activeKeyId;
  }

  /** Lists all active, retired, and revoked public keys in the key registry. */
  listTrustedKeys(): TrustedAuditKeyEntry[] {
    return Array.from(this.keyRegistry.values()).map((entry) => ({ ...entry }));
  }

  /** Records a privileged/admin action and signs the resulting audit entry. */
  async recordPrivilegedAction(
    write: AuditWrite,
    options: RecordPrivilegedActionOptions = {},
  ): Promise<AuditReceiptIssueResult> {
    // HTTP callers must pass roles from their guard. Internal callers that
    // omit the option keep the previous (unrestricted) behaviour.
    if (
      options.actorRoles &&
      !options.actorRoles.some((r) => PRIVILEGED_AUDIT_ROLES.includes(r as PrivilegedAuditRole))
    ) {
      throw new ForbiddenException('A signed audit receipt requires an admin or auditor actor');
    }

    const idempotencyKey = options.idempotencyKey?.trim();
    const payloadDigest = idempotencyKey ? computeWriteDigest(write) : undefined;
    if (idempotencyKey && payloadDigest) {
      const existing = this.receiptsByIdempotencyKey.get(idempotencyKey);
      if (existing) {
        if (existing.payloadDigest !== payloadDigest) {
          throw new ConflictException(
            `Idempotency key "${idempotencyKey}" was already used for a different admin change payload`,
          );
        }
        return existing.result;
      }
    }

    const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
    const retryBackoffMs = Math.max(0, options.retryBackoffMs ?? 10);

    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await this.audit.record(write);
        if (result.kind !== 'recorded' || !result.record) {
          // Validation / capacity rejection is deterministic: do not retry.
          throw new ServiceUnavailableException(
            `Audit receipt could not be issued: ${result.rejectReason || 'audit write rejected'}`,
          );
        }
        const receipt = signAuditReceipt(result.record, this.signer, {
          idempotencyKey,
          issuedAt: new Date().toISOString(),
        });
        const issued: AuditReceiptIssueResult = { record: result.record, receipt };
        this.storeReceipt(issued, idempotencyKey, payloadDigest);
        return issued;
      } catch (err) {
        if (err instanceof ServiceUnavailableException || err instanceof ForbiddenException || err instanceof ConflictException) {
          throw err;
        }
        lastError = err;
        if (attempt < maxAttempts && retryBackoffMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryBackoffMs * Math.pow(2, attempt - 1)));
        }
      }
    }

    throw new ServiceUnavailableException(
      `Audit receipt could not be issued after ${maxAttempts} attempt(s): ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
    );
  }

  /** Signs an existing audit entry without writing a new one. */
  issue(record: AuditRecord): SignedAuditReceipt {
    return signAuditReceipt(record, this.signer, { issuedAt: new Date().toISOString() });
  }

  /**
   * Retrieves a previously issued receipt by audit recordId (O(1) lookup).
   */
  getReceiptByRecordId(
    recordId: string,
    options: { actorRoles?: readonly string[] } = {},
  ): AuditReceiptIssueResult {
    if (
      options.actorRoles &&
      !options.actorRoles.some((r) => PRIVILEGED_AUDIT_ROLES.includes(r as PrivilegedAuditRole))
    ) {
      throw new ForbiddenException('Reading signed audit receipts requires an admin or auditor actor');
    }
    const found = this.receiptsByRecordId.get(recordId);
    if (!found) {
      throw new NotFoundException(`No signed audit receipt found for record "${recordId}"`);
    }
    return found;
  }

  /**
   * Verifies a receipt. By default accepts receipts signed by the active key
   * OR any non-revoked retired key in the registry; pass `trustedPublicKeys`
   * to override with an explicit verifier key set.
   */
  verify(
    record: AuditRecord,
    receipt: SignedAuditReceipt,
    trustedPublicKeys?: readonly string[],
  ): AuditReceiptVerification {
    const keys =
      trustedPublicKeys ??
      Array.from(this.keyRegistry.values())
        .filter((k) => k.status === 'active' || k.status === 'retired')
        .map((k) => k.publicKey);
    return verifyAuditReceipt(record, receipt, { trustedPublicKeys: keys });
  }

  /**
   * Admin-only zero-downtime key rotation (#716).
   * Retires the current public key (preserving verification of historical
   * receipts) and activates a freshly generated or supplied Ed25519 key pair.
   */
  rotateKey(options: { actorRoles?: readonly string[]; nextPrivateKeyPem?: string } = {}): TrustedAuditKeyEntry {
    this.assertAdminOnly(options.actorRoles, 'Key rotation requires an admin actor');

    let nextPair: AuditReceiptKeyPair;
    if (options.nextPrivateKeyPem) {
      const normalized = options.nextPrivateKeyPem.replace(/\\n/g, '\n');
      try {
        nextPair = { privateKey: normalized, publicKey: auditReceiptPublicKey(normalized) };
      } catch {
        throw new BadRequestException('Provided rotation key is not a valid PKCS#8 Ed25519 private key');
      }
    } else {
      nextPair = generateAuditReceiptKeyPair();
    }

    const nowIso = new Date().toISOString();
    const currentEntry = this.keyRegistry.get(this.activeKeyId);
    if (currentEntry) {
      currentEntry.status = 'retired';
      currentEntry.retiredAt = nowIso;
    }

    this.previousSigner = this.signer;
    this.signer = nextPair;
    this.activeKeyId = computeAuditReceiptKeyId(nextPair.publicKey);

    const nextEntry: TrustedAuditKeyEntry = {
      keyId: this.activeKeyId,
      publicKey: nextPair.publicKey,
      status: 'active',
      activatedAt: nowIso,
    };
    this.keyRegistry.set(this.activeKeyId, nextEntry);
    this.pruneKeyRegistry();
    return { ...nextEntry };
  }

  /**
   * Admin-only rollback to the immediately preceding signing key pair (#716).
   * Retires the rolled-back key so any receipts minted with it remain verifiable
   * unless explicitly revoked.
   */
  rollbackKeyRotation(options: { actorRoles?: readonly string[] } = {}): TrustedAuditKeyEntry {
    this.assertAdminOnly(options.actorRoles, 'Key rotation rollback requires an admin actor');
    if (!this.previousSigner) {
      throw new BadRequestException('No previous signing key available for rollback');
    }

    const nowIso = new Date().toISOString();
    const rolledBackEntry = this.keyRegistry.get(this.activeKeyId);
    if (rolledBackEntry) {
      rolledBackEntry.status = 'retired';
      rolledBackEntry.retiredAt = nowIso;
    }

    const restored = this.previousSigner;
    this.previousSigner = undefined;
    this.signer = restored;
    this.activeKeyId = computeAuditReceiptKeyId(restored.publicKey);

    const restoredEntry: TrustedAuditKeyEntry = {
      keyId: this.activeKeyId,
      publicKey: restored.publicKey,
      status: 'active',
      activatedAt: nowIso,
    };
    this.keyRegistry.set(this.activeKeyId, restoredEntry);
    return { ...restoredEntry };
  }

  /**
   * Admin-only emergency key revocation (#716).
   * Removes a retired/compromised key from the trusted verification set.
   * Refuses to revoke the currently active key without rotating first.
   */
  revokeKey(keyId: string, options: { actorRoles?: readonly string[] } = {}): TrustedAuditKeyEntry {
    this.assertAdminOnly(options.actorRoles, 'Key revocation requires an admin actor');
    if (keyId === this.activeKeyId) {
      throw new ConflictException('Cannot revoke the active signing key; rotate to a new key first');
    }
    const entry = this.keyRegistry.get(keyId);
    if (!entry) {
      throw new NotFoundException(`Unknown audit receipt keyId "${keyId}"`);
    }
    entry.status = 'revoked';
    entry.revokedAt = new Date().toISOString();
    return { ...entry };
  }

  private assertAdminOnly(actorRoles: readonly string[] | undefined, message: string): void {
    if (actorRoles && !actorRoles.includes('admin')) {
      throw new ForbiddenException(message);
    }
  }

  private storeReceipt(
    issued: AuditReceiptIssueResult,
    idempotencyKey?: string,
    payloadDigest?: string,
  ): void {
    this.receiptsByRecordId.set(issued.record.recordId, issued);
    if (this.receiptsByRecordId.size > MAX_STORED_RECEIPTS) {
      const oldestRecordId = this.receiptsByRecordId.keys().next().value;
      if (oldestRecordId !== undefined) {
        this.receiptsByRecordId.delete(oldestRecordId);
      }
    }
    if (idempotencyKey && payloadDigest) {
      this.receiptsByIdempotencyKey.set(idempotencyKey, { payloadDigest, result: issued });
      if (this.receiptsByIdempotencyKey.size > MAX_STORED_RECEIPTS) {
        const oldestKey = this.receiptsByIdempotencyKey.keys().next().value;
        if (oldestKey !== undefined) {
          this.receiptsByIdempotencyKey.delete(oldestKey);
        }
      }
    }
  }

  private pruneKeyRegistry(): void {
    if (this.keyRegistry.size <= MAX_TRUSTED_KEYS) return;
    for (const [kid, entry] of this.keyRegistry) {
      if (this.keyRegistry.size <= MAX_TRUSTED_KEYS) break;
      if (kid !== this.activeKeyId && entry.status !== 'active') {
        this.keyRegistry.delete(kid);
      }
    }
  }
}
