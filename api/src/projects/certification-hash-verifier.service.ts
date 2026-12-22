import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as crypto from 'crypto';
import { ProjectsService } from './projects.service';
import { IpfsService } from './ipfs.service';
import { RedisService } from '../common/services/redis.service';
import { EventLedgerService } from '../ledger/event-ledger.service';
import {
  CertificationHashVerificationResult,
  CertificationVersion,
  ProjectStatusEnum,
} from './interfaces/project.interface';

export interface VerifyCertificationBeforeIssuanceInput {
  numericProjectId?: number;
  projectHexId?: string;
  expectedCertificationHash?: string;
  expectedCertificationCid?: string;
  actorAddress?: string;
  requireVerification?: boolean;
}

@Injectable()
export class CertificationHashVerifierService {
  constructor(
    private readonly projectsService: ProjectsService,
    private readonly ipfsService: IpfsService,
    private readonly redis: RedisService,
    @Optional() private readonly ledger?: EventLedgerService,
  ) {}

  computePayloadHash(payload: unknown): string {
    if (Buffer.isBuffer(payload)) {
      return crypto.createHash('sha256').update(payload).digest('hex');
    }
    if (typeof payload === 'string') {
      return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
    }
    const canonical = this.canonicalize(payload);
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  }

  private canonicalize(value: unknown): string {
    if (value === null || typeof value !== 'object') {
      return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
      return `[${value.map((item) => this.canonicalize(item)).join(',')}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    return `{${keys
      .map((k) => `${JSON.stringify(k)}:${this.canonicalize(obj[k])}`)
      .join(',')}}`;
  }

  private normalizeSha256(hash: string, label: string): string {
    const trimmed = hash.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(trimmed)) {
      throw new BadRequestException(`${label} must be a 64-character SHA-256 hex digest`);
    }
    return trimmed;
  }

  private hashesEqual(aHex: string, bHex: string): boolean {
    const a = Buffer.from(aHex, 'hex');
    const b = Buffer.from(bHex, 'hex');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  private async resolveProjectId(input: VerifyCertificationBeforeIssuanceInput): Promise<number> {
    if (input.numericProjectId !== undefined) {
      if (!Number.isInteger(input.numericProjectId) || input.numericProjectId <= 0) {
        throw new BadRequestException('numericProjectId must be a positive integer');
      }
      return input.numericProjectId;
    }
    if (input.projectHexId) {
      const mapped = await this.redis.get(`project:hex:${input.projectHexId.toLowerCase()}`);
      if (mapped && /^\d+$/.test(mapped)) {
        return Number(mapped);
      }
    }
    throw new BadRequestException(
      'Unable to resolve numericProjectId for certification hash verification before issuance',
    );
  }

  private validateProvenanceChain(projectId: number, history: CertificationVersion[]): void {
    if (!history || history.length === 0) {
      throw new BadRequestException(
        `Project #${projectId} has no recorded certification versions; bond issuance is blocked`,
      );
    }
    for (let i = 0; i < history.length; i++) {
      const entry = history[i];
      if (entry.version !== i + 1) {
        throw new ConflictException(
          `Project #${projectId} certification provenance chain broken at index ${i} (version ${entry.version})`,
        );
      }
      const expectedPrev = i === 0 ? null : history[i - 1].cid;
      if (entry.previousCid !== expectedPrev) {
        throw new ConflictException(
          `Project #${projectId} certification provenance chain broken at version ${entry.version}: previousCid mismatch`,
        );
      }
    }
  }

  async verifyBeforeIssuance(
    input: VerifyCertificationBeforeIssuanceInput,
  ): Promise<CertificationHashVerificationResult> {
    const projectId = await this.resolveProjectId(input);
    const normalizedExpectedHash = input.expectedCertificationHash
      ? this.normalizeSha256(input.expectedCertificationHash, 'expectedCertificationHash')
      : undefined;

    const project = await this.projectsService.findOne(projectId);
    if (!project) {
      throw new BadRequestException(`Project #${projectId} not found`);
    }
    if (project.status !== ProjectStatusEnum.Approved) {
      throw new ForbiddenException(
        `Project #${projectId} is ${project.status}; only Approved projects may issue bonds`,
      );
    }

    const history = await this.projectsService.getCertificationHistory(projectId);
    this.validateProvenanceChain(projectId, history);

    const targetVersion = input.expectedCertificationCid
      ? history.find((v) => v.cid === input.expectedCertificationCid)
      : history[history.length - 1];

    if (!targetVersion) {
      throw new BadRequestException(
        `Certification CID ${input.expectedCertificationCid} not found in project #${projectId} certification history`,
      );
    }

    let computedHash: string;
    try {
      const payload = await this.ipfsService.getContent(targetVersion.cid);
      if (payload == null) {
        throw new ServiceUnavailableException(
          `Certification payload for CID ${targetVersion.cid} returned empty from IPFS; retry once available`,
        );
      }
      computedHash = this.computePayloadHash(payload);
    } catch (error) {
      if (error instanceof ServiceUnavailableException || error instanceof ConflictException) {
        throw error;
      }
      throw new ServiceUnavailableException(
        `Unable to retrieve certification CID ${targetVersion.cid} from IPFS for hash verification; safe to retry`,
      );
    }

    if (targetVersion.contentHash) {
      const pinnedHash = this.normalizeSha256(targetVersion.contentHash, 'stored contentHash');
      if (!this.hashesEqual(computedHash, pinnedHash)) {
        await this.recordAuditFailure(projectId, targetVersion, computedHash, pinnedHash, input.actorAddress);
        throw new ConflictException(
          `Project #${projectId} certification tamper detected: computed hash ${computedHash} does not match pinned hash ${pinnedHash}`,
        );
      }
    }

    if (normalizedExpectedHash && !this.hashesEqual(computedHash, normalizedExpectedHash)) {
      await this.recordAuditFailure(
        projectId,
        targetVersion,
        computedHash,
        normalizedExpectedHash,
        input.actorAddress,
      );
      throw new ConflictException(
        `Project #${projectId} certification hash verification failed: expected ${normalizedExpectedHash}, got ${computedHash}`,
      );
    }

    const verifiedAt = new Date().toISOString();
    const result: CertificationHashVerificationResult = {
      projectId,
      projectStatus: project.status,
      certificationVersion: targetVersion.version,
      certificationCid: targetVersion.cid,
      computedHash,
      ...(normalizedExpectedHash ? { expectedHash: normalizedExpectedHash } : {}),
      verified: true,
      verifiedAt,
      ...(input.actorAddress ? { verifiedBy: input.actorAddress } : {}),
    };

    await this.redis.setEx(
      `project:${projectId}:cert-verification:${computedHash}`,
      86_400,
      JSON.stringify(result),
    );
    await this.ledger?.appendSafe({
      type: 'project.certification.verified',
      actor: input.actorAddress ?? 'system:bond-issuance',
      subjectType: 'project-certification',
      subjectId: String(projectId),
      payload: result as unknown as Record<string, unknown>,
    });

    return result;
  }

  private async recordAuditFailure(
    projectId: number,
    version: CertificationVersion,
    computedHash: string,
    expectedHash: string,
    actorAddress?: string,
  ): Promise<void> {
    await this.ledger?.appendSafe({
      type: 'project.certification.verification_failed',
      actor: actorAddress ?? 'system:bond-issuance',
      subjectType: 'project-certification',
      subjectId: String(projectId),
      payload: {
        projectId,
        certificationVersion: version.version,
        certificationCid: version.cid,
        computedHash,
        expectedHash,
      },
    });
  }
}
