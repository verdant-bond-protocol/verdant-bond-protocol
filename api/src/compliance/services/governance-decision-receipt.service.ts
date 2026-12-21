import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'crypto';
import { stableStringify } from '../../audit/audit.canonical';

/**
 * Signed receipts for governance decisions (#780).
 *
 * Issues Ed25519-signed, canonical-hashed receipts for governance proposal
 * decisions (approve, reject, execute, veto, emergency_pause) while enforcing
 * vote-tally and quorum invariants, role-based authorization, and idempotent
 * retry semantics.
 */

export const GOVERNANCE_DECISION_OUTCOMES = [
  'approved',
  'rejected',
  'executed',
  'vetoed',
  'emergency_paused',
] as const;

export type GovernanceDecisionOutcome = (typeof GOVERNANCE_DECISION_OUTCOMES)[number];

export const GOVERNANCE_DECISION_SIGNER_ROLES = ['admin', 'governance_admin'] as const;

export interface GovernanceVoteTally {
  forVotes: number;
  againstVotes: number;
  abstainVotes: number;
  totalVotesCast: number;
  quorumRequired: number;
  eligibleVotingPower: number;
}

export interface GovernanceDecisionRequest {
  proposalId: string;
  outcome: GovernanceDecisionOutcome;
  actor: string;
  actorRoles: readonly string[];
  tally: GovernanceVoteTally;
  /** Optional timelock execution timestamp (ISO-8601). */
  effectiveAt?: string;
  /** Optional human-readable rationale. */
  reason?: string;
  /** Client-supplied idempotency key for safe retries. */
  idempotencyKey?: string;
}

export interface GovernanceDecisionPayload {
  receiptId: string;
  proposalId: string;
  outcome: GovernanceDecisionOutcome;
  actor: string;
  tally: GovernanceVoteTally;
  quorumMet: boolean;
  effectiveAt: string;
  reason: string | null;
  issuedAt: string;
}

export interface SignedGovernanceDecisionReceipt {
  algorithm: 'Ed25519';
  keyId: string;
  publicKeyPem: string;
  payload: GovernanceDecisionPayload;
  payloadHash: string;
  signature: string;
  idempotencyKey: string;
  replayed: boolean;
}

export interface GovernanceDecisionVerificationResult {
  valid: boolean;
  reason?:
    | 'payload_hash_mismatch'
    | 'signature_invalid'
    | 'unknown_key'
    | 'invariant_violation';
  receiptId: string;
  proposalId: string;
}

interface LedgerRecord {
  fingerprint: string;
  receipt: SignedGovernanceDecisionReceipt;
}

@Injectable()
export class GovernanceDecisionReceiptService {
  private readonly keyId: string;
  private readonly publicKeyPem: string;
  private readonly privateKeyPem: string;
  private readonly ledger = new Map<string, LedgerRecord>();
  private readonly receiptsById = new Map<string, SignedGovernanceDecisionReceipt>();

  constructor() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    this.privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    this.keyId = createHash('sha256').update(this.publicKeyPem).digest('hex').slice(0, 16);
  }

  getPublicKey(): { keyId: string; publicKeyPem: string; algorithm: 'Ed25519' } {
    return {
      keyId: this.keyId,
      publicKeyPem: this.publicKeyPem,
      algorithm: 'Ed25519',
    };
  }

  /**
   * Issue a signed receipt for a governance decision.
   *
   * Ordering guarantees:
   * 1. Authorization is enforced before any invariant or ledger mutation.
   * 2. Vote-tally & quorum invariants are validated before signing.
   * 3. Idempotent retries with the same (proposalId, actor, idempotencyKey)
   *    and identical payload replay the stored receipt (`replayed: true`).
   * 4. Reusing an idempotencyKey with a conflicting payload throws 409 Conflict.
   */
  issueDecisionReceipt(req: GovernanceDecisionRequest): SignedGovernanceDecisionReceipt {
    // 1. Authorization path
    if (!req.actor || req.actor.trim().length === 0) {
      throw new ForbiddenException('Governance decision receipt requires an authenticated actor');
    }
    const authorized = req.actorRoles.some((role) =>
      (GOVERNANCE_DECISION_SIGNER_ROLES as readonly string[]).includes(role),
    );
    if (!authorized) {
      throw new ForbiddenException(
        `Actor "${req.actor}" lacks required governance signer role (${GOVERNANCE_DECISION_SIGNER_ROLES.join(' or ')})`,
      );
    }

    if (!req.proposalId || req.proposalId.trim().length === 0) {
      throw new BadRequestException('proposalId is required');
    }
    if (!GOVERNANCE_DECISION_OUTCOMES.includes(req.outcome)) {
      throw new BadRequestException(`Unsupported governance decision outcome: ${String(req.outcome)}`);
    }

    // 2. Financial / governance vote-tally invariants
    const quorumMet = this.validateTallyInvariants(req.outcome, req.tally);

    // 3. Idempotency / retry path
    const idempotencyKey = req.idempotencyKey?.trim() || randomUUID();
    const ledgerKey = `${req.proposalId}:${req.actor}:${idempotencyKey}`;
    const fingerprint = createHash('sha256')
      .update(
        stableStringify({
          proposalId: req.proposalId,
          outcome: req.outcome,
          actor: req.actor,
          tally: req.tally,
          effectiveAt: req.effectiveAt ?? null,
          reason: req.reason ?? null,
        }),
      )
      .digest('hex');

    const existing = this.ledger.get(ledgerKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new ConflictException(
          'Idempotency-Key was already used with a different governance decision payload',
        );
      }
      return {
        ...existing.receipt,
        replayed: true,
      };
    }

    // 4. Construct canonical payload and sign with Ed25519
    const issuedAt = new Date().toISOString();
    const payload: GovernanceDecisionPayload = {
      receiptId: `gov-rcpt-${randomUUID()}`,
      proposalId: req.proposalId,
      outcome: req.outcome,
      actor: req.actor,
      tally: { ...req.tally },
      quorumMet,
      effectiveAt: req.effectiveAt ?? issuedAt,
      reason: req.reason ?? null,
      issuedAt,
    };

    const canonical = stableStringify(payload);
    const payloadHash = createHash('sha256').update(canonical).digest('hex');
    const signature = sign(null, Buffer.from(canonical, 'utf8'), this.privateKeyPem).toString('base64');

    const receipt: SignedGovernanceDecisionReceipt = {
      algorithm: 'Ed25519',
      keyId: this.keyId,
      publicKeyPem: this.publicKeyPem,
      payload,
      payloadHash,
      signature,
      idempotencyKey,
      replayed: false,
    };

    this.ledger.set(ledgerKey, { fingerprint, receipt });
    this.receiptsById.set(receipt.payload.receiptId, receipt);

    return receipt;
  }

  /**
   * Verify a signed governance decision receipt (read-only; safe for auditors).
   */
  verifyDecisionReceipt(receipt: SignedGovernanceDecisionReceipt): GovernanceDecisionVerificationResult {
    const base = {
      receiptId: receipt.payload.receiptId,
      proposalId: receipt.payload.proposalId,
    };

    if (receipt.keyId !== this.keyId || receipt.publicKeyPem !== this.publicKeyPem) {
      return { ...base, valid: false, reason: 'unknown_key' };
    }

    try {
      this.validateTallyInvariants(receipt.payload.outcome, receipt.payload.tally);
    } catch {
      return { ...base, valid: false, reason: 'invariant_violation' };
    }

    const canonical = stableStringify(receipt.payload);
    const expectedHash = createHash('sha256').update(canonical).digest('hex');
    if (expectedHash !== receipt.payloadHash) {
      return { ...base, valid: false, reason: 'payload_hash_mismatch' };
    }

    const ok = verify(
      null,
      Buffer.from(canonical, 'utf8'),
      this.publicKeyPem,
      Buffer.from(receipt.signature, 'base64'),
    );
    if (!ok) {
      return { ...base, valid: false, reason: 'signature_invalid' };
    }

    return { ...base, valid: true };
  }

  getReceiptById(receiptId: string): SignedGovernanceDecisionReceipt | undefined {
    return this.receiptsById.get(receiptId);
  }

  private validateTallyInvariants(
    outcome: GovernanceDecisionOutcome,
    tally: GovernanceVoteTally,
  ): boolean {
    const values = [
      tally.forVotes,
      tally.againstVotes,
      tally.abstainVotes,
      tally.totalVotesCast,
      tally.quorumRequired,
      tally.eligibleVotingPower,
    ];
    if (values.some((v) => !Number.isInteger(v) || v < 0)) {
      throw new BadRequestException('All governance vote tally values must be non-negative integers');
    }

    const sum = tally.forVotes + tally.againstVotes + tally.abstainVotes;
    if (sum !== tally.totalVotesCast) {
      throw new BadRequestException(
        `Vote tally invariant violated: for(${tally.forVotes}) + against(${tally.againstVotes}) + abstain(${tally.abstainVotes}) != totalVotesCast(${tally.totalVotesCast})`,
      );
    }

    if (tally.totalVotesCast > tally.eligibleVotingPower) {
      throw new BadRequestException(
        `Vote tally invariant violated: totalVotesCast(${tally.totalVotesCast}) exceeds eligibleVotingPower(${tally.eligibleVotingPower})`,
      );
    }

    const quorumMet = tally.totalVotesCast >= tally.quorumRequired;

    if (outcome === 'approved' || outcome === 'executed') {
      if (!quorumMet) {
        throw new BadRequestException(
          `Cannot issue "${outcome}" receipt when quorum is not met (${tally.totalVotesCast} < ${tally.quorumRequired})`,
        );
      }
      if (tally.forVotes <= tally.againstVotes) {
        throw new BadRequestException(
          `Cannot issue "${outcome}" receipt without majority forVotes (${tally.forVotes} <= ${tally.againstVotes})`,
        );
      }
    }

    return quorumMet;
  }
}
