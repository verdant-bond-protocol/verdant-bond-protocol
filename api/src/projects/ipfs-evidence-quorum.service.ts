import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { IpfsService, PinVerification } from './ipfs.service';

export type ProviderQuorumHealth = 'healthy' | 'corrupted' | 'unreachable';
export type QuorumStatus = 'healthy' | 'degraded' | 'quorum_lost';
export type RepairOutcome =
  | 'already_healthy'
  | 'repaired'
  | 'degraded_quorum_met'
  | 'escalation_required';

export interface ProviderQuorumCheck {
  provider: string;
  retrievable: boolean;
  hashMatches: boolean | null;
  status: ProviderQuorumHealth;
}

export interface EvidenceQuorumReport {
  cid: string;
  expectedSha256Hex: string | null;
  requiredQuorum: number;
  totalProviders: number;
  healthyCount: number;
  corruptedCount: number;
  unreachableCount: number;
  quorumMet: boolean;
  status: QuorumStatus;
  providers: ProviderQuorumCheck[];
  checkedAt: string;
}

export interface CheckEvidenceQuorumInput {
  cid: string;
  expectedSha256Hex?: string;
  requiredQuorum?: number;
}

export interface RepairEvidenceQuorumInput extends CheckEvidenceQuorumInput {
  maxRetries?: number;
  idempotencyKey?: string;
}

export interface EvidenceRepairReport {
  cid: string;
  outcome: RepairOutcome;
  repaired: boolean;
  escalationRequired: boolean;
  escalationReason: string | null;
  attempts: number;
  maxRetries: number;
  initial: EvidenceQuorumReport;
  final: EvidenceQuorumReport;
  errors: string[];
  completedAt: string;
}

interface IdempotencyRecord {
  fingerprint: string;
  result: EvidenceRepairReport;
}

const CID_PATTERN = /^[a-zA-Z0-9]{10,128}$/;
const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/;
const DEFAULT_MAX_RETRIES = 2;
const MAX_ALLOWED_RETRIES = 5;

/**
 * IPFS evidence quorum verification and bounded repair service (issue #775).
 *
 * Verifies that an evidence CID is retrievable (and digest-matched when
 * `expectedSha256Hex` is provided) across at least `requiredQuorum` pinning
 * providers. When degraded or below quorum, performs bounded, idempotent
 * re-pinning retries and escalates cleanly on persistent failure or digest
 * corruption without mutating on-chain or audit records.
 */
@Injectable()
export class IpfsEvidenceQuorumService {
  private readonly logger = new Logger(IpfsEvidenceQuorumService.name);
  private readonly repairIdempotency = new Map<string, IdempotencyRecord>();

  constructor(private readonly ipfs: IpfsService) {}

  async checkQuorum(input: CheckEvidenceQuorumInput): Promise<EvidenceQuorumReport> {
    const cid = this.validateCid(input.cid);
    const expectedSha256Hex = this.validateOptionalSha256(input.expectedSha256Hex);
    const checks = await this.ipfs.verifyPin(cid, expectedSha256Hex ?? undefined);
    const requiredQuorum = this.resolveRequiredQuorum(input.requiredQuorum, checks.length);
    return this.buildReport(cid, expectedSha256Hex, requiredQuorum, checks);
  }

  async repairEvidence(input: RepairEvidenceQuorumInput): Promise<EvidenceRepairReport> {
    const cid = this.validateCid(input.cid);
    const expectedSha256Hex = this.validateOptionalSha256(input.expectedSha256Hex);
    const maxRetries = this.validateMaxRetries(input.maxRetries);

    const fingerprint = this.fingerprint({
      cid,
      expectedSha256Hex,
      requiredQuorum: input.requiredQuorum ?? null,
      maxRetries,
    });

    if (input.idempotencyKey) {
      const cached = this.repairIdempotency.get(input.idempotencyKey);
      if (cached) {
        if (cached.fingerprint !== fingerprint) {
          throw new ConflictException(
            'Idempotency-Key reused with different evidence repair parameters',
          );
        }
        return { ...cached.result };
      }
    }

    const initial = await this.checkQuorum({
      cid,
      expectedSha256Hex: expectedSha256Hex ?? undefined,
      requiredQuorum: input.requiredQuorum,
    });

    if (initial.status === 'healthy') {
      return this.recordAndReturn(input.idempotencyKey, fingerprint, {
        cid,
        outcome: 'already_healthy',
        repaired: false,
        escalationRequired: false,
        escalationReason: null,
        attempts: 0,
        maxRetries,
        initial,
        final: initial,
        errors: [],
        completedAt: new Date().toISOString(),
      });
    }

    // Safety invariant: never blindly re-pin when content corruption (digest mismatch) is detected.
    if (initial.corruptedCount > 0) {
      const reason = `Digest mismatch detected on ${initial.corruptedCount} provider(s); automatic re-pin halted for operator investigation`;
      this.logger.error(`IPFS QUORUM CORRUPTION: cid=${cid} ${reason}`);
      return this.recordAndReturn(input.idempotencyKey, fingerprint, {
        cid,
        outcome: 'escalation_required',
        repaired: false,
        escalationRequired: true,
        escalationReason: reason,
        attempts: 0,
        maxRetries,
        initial,
        final: initial,
        errors: [],
        completedAt: new Date().toISOString(),
      });
    }

    const errors: string[] = [];
    let current = initial;
    let attempts = 0;

    while (attempts < maxRetries && current.status !== 'healthy') {
      attempts += 1;
      try {
        await this.ipfs.pin(cid);
      } catch (err: any) {
        const message = err?.message || 'unknown pin error';
        errors.push(`attempt ${attempts}: ${message}`);
        this.logger.warn(`IPFS repair attempt ${attempts}/${maxRetries} failed for cid=${cid}: ${message}`);
      }

      const recheck = await this.ipfs.verifyPin(cid, expectedSha256Hex ?? undefined);
      current = this.buildReport(cid, expectedSha256Hex, initial.requiredQuorum, recheck);

      if (current.corruptedCount > 0) {
        const reason = `Digest mismatch detected during repair attempt ${attempts}; halted`;
        this.logger.error(`IPFS QUORUM CORRUPTION: cid=${cid} ${reason}`);
        return this.recordAndReturn(input.idempotencyKey, fingerprint, {
          cid,
          outcome: 'escalation_required',
          repaired: false,
          escalationRequired: true,
          escalationReason: reason,
          attempts,
          maxRetries,
          initial,
          final: current,
          errors,
          completedAt: new Date().toISOString(),
        });
      }
    }

    let outcome: RepairOutcome;
    let escalationRequired = false;
    let escalationReason: string | null = null;

    if (current.status === 'healthy') {
      outcome = 'repaired';
    } else if (current.quorumMet) {
      outcome = 'degraded_quorum_met';
    } else {
      outcome = 'escalation_required';
      escalationRequired = true;
      escalationReason = `Quorum not met after ${attempts} repair attempt(s): ${current.healthyCount}/${current.requiredQuorum} healthy`;
      this.logger.error(`IPFS QUORUM ESCALATION: cid=${cid} ${escalationReason}`);
    }

    return this.recordAndReturn(input.idempotencyKey, fingerprint, {
      cid,
      outcome,
      repaired: current.healthyCount > initial.healthyCount && current.quorumMet,
      escalationRequired,
      escalationReason,
      attempts,
      maxRetries,
      initial,
      final: current,
      errors,
      completedAt: new Date().toISOString(),
    });
  }

  private buildReport(
    cid: string,
    expectedSha256Hex: string | null,
    requiredQuorum: number,
    checks: PinVerification[],
  ): EvidenceQuorumReport {
    const providers: ProviderQuorumCheck[] = checks.map((c) => {
      let status: ProviderQuorumHealth;
      if (!c.retrievable) {
        status = 'unreachable';
      } else if (c.hashMatches === false) {
        status = 'corrupted';
      } else {
        status = 'healthy';
      }
      return {
        provider: c.provider,
        retrievable: c.retrievable,
        hashMatches: c.hashMatches,
        status,
      };
    });

    const healthyCount = providers.filter((p) => p.status === 'healthy').length;
    const corruptedCount = providers.filter((p) => p.status === 'corrupted').length;
    const unreachableCount = providers.filter((p) => p.status === 'unreachable').length;
    const quorumMet = healthyCount >= requiredQuorum && corruptedCount === 0;

    let status: QuorumStatus;
    if (!quorumMet) {
      status = 'quorum_lost';
    } else if (unreachableCount > 0) {
      status = 'degraded';
    } else {
      status = 'healthy';
    }

    return {
      cid,
      expectedSha256Hex,
      requiredQuorum,
      totalProviders: providers.length,
      healthyCount,
      corruptedCount,
      unreachableCount,
      quorumMet,
      status,
      providers,
      checkedAt: new Date().toISOString(),
    };
  }

  private recordAndReturn(
    idempotencyKey: string | undefined,
    fingerprint: string,
    result: EvidenceRepairReport,
  ): EvidenceRepairReport {
    if (idempotencyKey) {
      this.repairIdempotency.set(idempotencyKey, { fingerprint, result: { ...result } });
    }
    return { ...result };
  }

  private validateCid(cid: string): string {
    const trimmed = typeof cid === 'string' ? cid.trim() : '';
    if (!CID_PATTERN.test(trimmed)) {
      throw new BadRequestException('cid must be a valid alphanumeric IPFS CID');
    }
    return trimmed;
  }

  private validateOptionalSha256(sha256Hex?: string): string | null {
    if (sha256Hex === undefined || sha256Hex === null || sha256Hex === '') {
      return null;
    }
    const trimmed = typeof sha256Hex === 'string' ? sha256Hex.trim() : '';
    if (!SHA256_HEX_PATTERN.test(trimmed)) {
      throw new BadRequestException('expectedSha256Hex must be a 64-character hex digest');
    }
    return trimmed.toLowerCase();
  }

  private resolveRequiredQuorum(requested: number | undefined, totalProviders: number): number {
    const effectiveTotal = Math.max(totalProviders, 1);
    if (requested === undefined) {
      return Math.min(2, effectiveTotal);
    }
    if (!Number.isInteger(requested) || requested < 1 || requested > effectiveTotal) {
      throw new BadRequestException(
        `requiredQuorum must be an integer between 1 and ${effectiveTotal}`,
      );
    }
    return requested;
  }

  private validateMaxRetries(maxRetries?: number): number {
    if (maxRetries === undefined) return DEFAULT_MAX_RETRIES;
    if (!Number.isInteger(maxRetries) || maxRetries < 1 || maxRetries > MAX_ALLOWED_RETRIES) {
      throw new BadRequestException(
        `maxRetries must be an integer between 1 and ${MAX_ALLOWED_RETRIES}`,
      );
    }
    return maxRetries;
  }

  private fingerprint(payload: Record<string, unknown>): string {
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  }
}
