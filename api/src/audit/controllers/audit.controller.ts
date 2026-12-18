import {
  Controller,
  Post,
  Get,
  Body,
  Headers,
  Param,
  Query,
  Req,
  Optional,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { AuditService, VerificationReport } from '../audit.service';
import {
  AuditReceiptIssueResult,
  AuditReceiptService,
  TrustedAuditKeyEntry,
} from '../audit-receipt.service';
import { AuditReceiptVerification, SignedAuditReceipt } from '../audit.receipt';
import { AuditWrite } from '../classes/audit.classes';
import { AuditRecord } from '../audit.interface';
import { EvidenceBundle } from '../evidence-bundle';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { AdminGuard } from '../../common/guards/admin.guard';

/**
 * Audit trail API (issue #260 & #716).
 *
 * Writes are authenticated (any logged-in principal may record a change it
 * performed); signed admin change receipts, key rotation, verification, and
 * history reads are admin-only.
 */
@Controller('api/v1/audit')
@UseGuards(JwtAuthGuard)
export class AuditController {
  constructor(
    private readonly audit: AuditService,
    @Optional() private readonly receipts?: AuditReceiptService,
  ) {}

  @Post('record')
  async record(@Body() body: AuditWrite): Promise<{ chainHead: string | null }> {
    const result = await this.audit.record(body);
    return { chainHead: result.record?.hash ?? null };
  }

  /**
   * Records an admin change and returns an Ed25519-signed audit receipt (#716).
   * Supports idempotent retries via the `Idempotency-Key` header.
   */
  @Post('admin-change')
  @UseGuards(AdminGuard)
  async recordAdminChange(
    @Body() body: AuditWrite,
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Req() req: { user?: { walletAddress?: string; roles?: string[] } },
  ): Promise<AuditReceiptIssueResult> {
    const receiptService = this.requireReceiptService();
    return receiptService.recordPrivilegedAction(
      {
        ...body,
        actor: body.actor || req.user?.walletAddress || 'admin',
      },
      {
        actorRoles: this.effectiveAdminRoles(req.user?.roles),
        idempotencyKey,
      },
    );
  }

  /** Lists active and retired public signing keys for offline receipt verification (#716). */
  @Get('receipts/keys')
  @UseGuards(AdminGuard)
  listReceiptKeys(): TrustedAuditKeyEntry[] {
    return this.requireReceiptService().listTrustedKeys();
  }

  /** Verifies a signed audit receipt against the active and retired key registry (#716). */
  @Post('receipts/verify')
  @UseGuards(AdminGuard)
  verifyReceipt(
    @Body() body: { record: AuditRecord; receipt: SignedAuditReceipt; trustedPublicKeys?: string[] },
  ): AuditReceiptVerification {
    return this.requireReceiptService().verify(body.record, body.receipt, body.trustedPublicKeys);
  }

  /** Rotates the active Ed25519 signing key while keeping prior keys trusted for verification (#716). */
  @Post('receipts/rotate-key')
  @UseGuards(AdminGuard)
  rotateReceiptKey(
    @Req() req: { user?: { roles?: string[] } },
  ): TrustedAuditKeyEntry {
    return this.requireReceiptService().rotateKey({ actorRoles: this.effectiveAdminRoles(req.user?.roles) });
  }

  /** Retrieves a previously issued signed audit receipt by recordId (#716). */
  @Get('receipts/:recordId')
  @UseGuards(AdminGuard)
  getReceipt(
    @Param('recordId') recordId: string,
    @Req() req: { user?: { roles?: string[] } },
  ): AuditReceiptIssueResult {
    return this.requireReceiptService().getReceiptByRecordId(recordId, {
      actorRoles: this.effectiveAdminRoles(req.user?.roles),
    });
  }

  // Verification rebuilds hashes from stored content, so it is never itself
  // a mutation. Admin-gated because the report enumerates every checkable
  // entity id.
  @Get('verify/:entityType/:entityId')
  @UseGuards(AdminGuard)
  async verify(
    @Param('entityType') entityType: string,
    @Param('entityId') entityId: string,
  ): Promise<VerificationReport> {
    return this.audit.verifyEntity(entityType, entityId);
  }

  @Get('history/:entityType/:entityId')
  @UseGuards(AdminGuard)
  async history(
    @Param('entityType') entityType: string,
    @Param('entityId') entityId: string,
  ): Promise<AuditRecord[]> {
    return this.audit.getEntityHistory(entityType, entityId);
  }

  // Redacted support evidence (#351): admin-only and tied to a case id; the
  // export is recorded in the audit chain under `evidence-bundle/<caseId>`.
  @Get('evidence/:entityType/:entityId')
  @UseGuards(AdminGuard)
  async evidence(
    @Param('entityType') entityType: string,
    @Param('entityId') entityId: string,
    @Query('caseId') caseId: string,
    @Req() req: { user?: { walletAddress?: string } },
  ): Promise<EvidenceBundle> {
    return this.audit.exportEvidenceBundle(entityType, entityId, caseId, req.user?.walletAddress ?? 'unknown');
  }

  @Get('stats')
  async stats() {
    return this.audit.getStats();
  }

  private requireReceiptService(): AuditReceiptService {
    if (!this.receipts) {
      throw new ServiceUnavailableException('AuditReceiptService is not configured');
    }
    return this.receipts;
  }

  /**
   * `AdminGuard` authorizes maintainers by `STELLAR_PUBLIC_KEY` even when the
   * JWT payload omits explicit `roles` (so `JwtStrategy` sets `roles: []`).
   * Preserve existing roles while ensuring `'admin'` is present post-guard.
   */
  private effectiveAdminRoles(roles?: readonly string[]): string[] {
    return Array.from(new Set([...(roles ?? []), 'admin']));
  }
}
