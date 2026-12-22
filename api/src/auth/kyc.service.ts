import { Injectable, BadRequestException, ForbiddenException, NotFoundException, Optional, UnauthorizedException } from '@nestjs/common';
import { RedisService } from '../common/services/redis.service';
import { KycStoreService } from '../common/services/kyc-store.service';
import { InvestorEligibilityCacheService } from './investor-eligibility-cache.service';
import {
  KycAuditEntry,
  KycDecisionHistoryResponse,
  KycEvidenceReference,
  KycProvenanceVerificationResult,
  KycRecord,
  KycStatus,
  KycStatusSource,
} from '../common/interfaces/authenticated-request.interface';

const CACHE_KEY = (address: string) => `kyc:${address}`;
const CACHE_TTL_SECONDS = 60;

const STATUS_ORDER: KycStatus[] = [
  KycStatus.NONE,
  KycStatus.PENDING,
  KycStatus.REJECTED,
  KycStatus.EXPIRED,
  KycStatus.VERIFIED,
  KycStatus.ACCREDITED,
];

const ELIGIBLE_ELIGIBILITY_SET = new Set<KycStatus>([
  KycStatus.VERIFIED,
  KycStatus.ACCREDITED,
]);

@Injectable()
export class KycService {
  constructor(
    private readonly redis: RedisService,
    private readonly store: KycStoreService,
    @Optional() private readonly eligibilityCache?: InvestorEligibilityCacheService,
  ) {}

  private async writeThroughCache(record: KycRecord): Promise<void> {
    await this.redis.set(
      CACHE_KEY(record.address),
      JSON.stringify(record),
      { EX: CACHE_TTL_SECONDS },
    );
  }

  private async invalidateCache(address: string): Promise<void> {
    await this.redis.del(CACHE_KEY(address));
  }

  private isExpired(record: KycRecord): boolean {
    return record.expiresAt != null && record.expiresAt <= Date.now();
  }

  private resolveEffectiveStatus(record: KycRecord): KycStatus {
    if (this.isExpired(record) && ELIGIBLE_ELIGIBILITY_SET.has(record.status)) {
      return KycStatus.EXPIRED;
    }
    return record.status;
  }

  async getRecord(address: string): Promise<KycRecord> {
    const cacheHit = await this.redis.get(CACHE_KEY(address));
    if (cacheHit) {
      try {
        const parsed = JSON.parse(cacheHit) as KycRecord;
        return parsed;
      } catch {
        await this.invalidateCache(address);
      }
    }

    const fromStore = await this.store.get(address);
    if (fromStore) {
      await this.writeThroughCache(fromStore);
      return fromStore;
    }

    const { record: created } = await this.transitionStatus(address, KycStatus.PENDING, {
      source: 'system',
      reason: 'Initial KYC record created on first lookup',
    });
    return created;
  }

  async getStatus(address: string): Promise<KycStatus> {
    const record = await this.getRecord(address);
    return this.resolveEffectiveStatus(record);
  }

  async getFullStatus(address: string): Promise<KycRecord> {
    const record = await this.getRecord(address);
    const effective = this.resolveEffectiveStatus(record);
    if (effective !== record.status) {
      const { record: updated } = await this.transitionStatus(
        address,
        KycStatus.EXPIRED,
        {
          source: 'system',
          reason: `Verification expired at ${new Date(record.expiresAt!).toISOString()}`,
          expiresAt: record.expiresAt,
        },
      );
      return updated;
    }
    return record;
  }

  async listAudit(address: string, limit = 100): Promise<KycAuditEntry[]> {
    return this.store.listAudit(address, limit);
  }

  /**
   * Returns ordered KYC decision history along with cryptographic hash-chain
   * provenance verification (#610).
   */
  async getDecisionHistory(
    address: string,
    opts: { limit?: number; status?: KycStatus; reviewer?: string } = {},
  ): Promise<KycDecisionHistoryResponse> {
    const limit = opts.limit ?? 100;
    const all = await this.store.listAudit(address, Math.max(limit, 500));
    const filtered = all.filter((entry) => {
      if (opts.status && entry.toStatus !== opts.status) return false;
      if (opts.reviewer && entry.actor !== opts.reviewer) return false;
      return true;
    });
    const decisions = filtered.slice(-limit);
    const provenance = await this.store.verifyDecisionChain(address);
    return {
      address,
      decisions,
      total: filtered.length,
      provenance,
    };
  }

  async verifyDecisionProvenance(address: string): Promise<KycProvenanceVerificationResult> {
    return this.store.verifyDecisionChain(address);
  }

  /**
   * Records an authorized reviewer KYC decision with mandatory reviewer
   * identity, evidence provenance, and idempotency support (#610).
   */
  async recordDecision(input: {
    address: string;
    toStatus: KycStatus;
    reviewerAddress: string;
    reviewerRole?: string;
    reason: string;
    evidenceRefs: KycEvidenceReference[];
    providerReference?: string | null;
    expiresAt?: number | null;
    idempotencyKey?: string;
    source?: KycStatusSource;
    hasReviewerPermission?: boolean;
  }): Promise<{ record: KycRecord; entry: KycAuditEntry; isNew: boolean }> {
    if (!input.reviewerAddress || !input.reviewerAddress.trim()) {
      throw new ForbiddenException('Authenticated reviewer identity is required');
    }
    if (input.hasReviewerPermission === false) {
      throw new ForbiddenException('Reviewer lacks KYC decision authorization');
    }
    if (!input.reason || !input.reason.trim()) {
      throw new BadRequestException('Decision reason is required');
    }
    if (!Array.isArray(input.evidenceRefs) || input.evidenceRefs.length === 0) {
      throw new BadRequestException(
        'At least one evidence reference with SHA-256 contentHash is required for KYC decisions',
      );
    }

    return this.transitionStatus(input.address, input.toStatus, {
      source: input.source ?? 'admin',
      actor: input.reviewerAddress.trim(),
      reviewerRole: input.reviewerRole ?? 'compliance_reviewer',
      reason: input.reason.trim(),
      providerReference: input.providerReference ?? null,
      evidenceRefs: input.evidenceRefs,
      idempotencyKey: input.idempotencyKey ?? null,
      expiresAt: input.expiresAt ?? null,
    });
  }

  async listAll(): Promise<KycRecord[]> {
    return (await this.store.list()).map((r) => ({
      ...r,
      status: this.resolveEffectiveStatus(r),
    }));
  }

  async transitionStatus(
    address: string,
    toStatus: KycStatus,
    opts: {
      source?: KycStatusSource;
      actor?: string | null;
      reviewerRole?: string | null;
      reason?: string | null;
      providerReference?: string | null;
      evidenceRefs?: KycEvidenceReference[];
      idempotencyKey?: string | null;
      expiresAt?: number | null;
    } = {},
  ): Promise<{ record: KycRecord; entry: KycAuditEntry; isNew: boolean }> {
    if (!Object.values(KycStatus).includes(toStatus)) {
      throw new BadRequestException(`Invalid KYC status: ${toStatus}`);
    }

    const source = opts.source ?? 'admin';
    const result = await this.store.applyTransition({
      address,
      toStatus,
      source,
      actor: opts.actor ?? null,
      reviewerRole: opts.reviewerRole ?? null,
      reason: opts.reason ?? null,
      providerReference: opts.providerReference ?? null,
      evidenceRefs: opts.evidenceRefs,
      idempotencyKey: opts.idempotencyKey ?? null,
      expiresAt: opts.expiresAt ?? null,
    });

    if (result.isNew || (result.entry as KycAuditEntry).id) {
      await this.invalidateCache(address);
      await this.writeThroughCache(result.record);
      this.eligibilityCache?.onKycStatusChanged(
        address,
        `kyc:transition_failed->${toStatus}`,
        null,
        toStatus,
      );
      throw err;
    }

    if (result.isNew || (result.entry as KycAuditEntry).id) {
      try {
        await this.invalidateCache(address);
        await this.writeThroughCache(result.record);
      } finally {
        // Runs after the Redis refresh, and also when Redis fails: a Redis
        // outage must not leave a stale "eligible" decision cached after a
        // committed KYC change, and any lookup that read the old Redis record
        // in the meantime started on the old generation, so its write is
        // discarded (#783).
        this.eligibilityCache?.onKycStatusChanged(
          address,
          (result.entry as KycAuditEntry).fromStatus ?? null,
          result.record.status,
        );
      }
    }
    return result;
  }

  async updateStatus(address: string, status: KycStatus): Promise<void> {
    await this.transitionStatus(address, status, { source: 'admin' });
  }

  async reject(
    address: string,
    reason: string,
    opts: { actor?: string | null; providerReference?: string | null } = {},
  ): Promise<KycRecord> {
    const { record } = await this.transitionStatus(address, KycStatus.REJECTED, {
      source: 'admin',
      actor: opts.actor ?? null,
      reason,
      providerReference: opts.providerReference ?? null,
    });
    return record;
  }

  async verify(
    address: string,
    opts: {
      actor?: string | null;
      reason?: string | null;
      providerReference?: string | null;
      expiresAt?: number | null;
      accredited?: boolean;
    } = {},
  ): Promise<KycRecord> {
    const toStatus = opts.accredited ? KycStatus.ACCREDITED : KycStatus.VERIFIED;
    const { record } = await this.transitionStatus(address, toStatus, {
      source: 'provider',
      actor: opts.actor ?? null,
      reason: opts.reason ?? 'KYC verification completed',
      providerReference: opts.providerReference ?? null,
      expiresAt: opts.expiresAt ?? null,
    });
    return record;
  }

  async isEligible(address: string, requiredStatus: KycStatus): Promise<boolean> {
    const actual = await this.getStatus(address);
    return this.compareStatus(actual, requiredStatus);
  }

  async isEligibleRecord(address: string, requiredStatus: KycStatus): Promise<{ eligible: boolean; record: KycRecord }> {
    const record = await this.getFullStatus(address);
    const eligible = this.compareStatus(record.status, requiredStatus);
    return { eligible, record };
  }

  private compareStatus(actual: KycStatus, required: KycStatus): boolean {
    return STATUS_ORDER.indexOf(actual) >= STATUS_ORDER.indexOf(required);
  }
}
