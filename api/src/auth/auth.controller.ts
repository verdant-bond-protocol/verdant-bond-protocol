import {
  Controller, Get, Post, Body, Req, Query,
  HttpCode, HttpStatus, UseGuards, Param, NotFoundException, ForbiddenException,
} from '@nestjs/common';
import { AuthService } from './auth.service';
import { KycService } from './kyc.service';
import { ChallengeDto } from './dto/challenge.dto';
import { VerifySignatureDto } from './dto/verify-signature.dto';
import { RefreshTokenDto } from './dto/refresh-token.dto';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { KycAuditEntry, KycDecisionHistoryResponse, KycEvidenceReference, KycProvenanceVerificationResult, KycRecord, KycStatus, KycStatusSource } from '../common/interfaces/authenticated-request.interface';
import { Permission, Role, RolePermissions } from './rbac';
import {
  ChallengeResponse,
  AuthTokenResponse,
  UserProfileResponse,
} from './interfaces/auth.interface';
import { RateLimit } from '../common/decorators/rate-limit.decorator';
import { SessionService } from './session.service';
import {
  canRevokeSessions,
  canTriggerSecurityInvalidation,
  SecurityEventInvalidationInput,
  SecurityEventInvalidationRecord,
  SYSTEM_SECURITY_ACTOR,
} from './session-revocation.interface';

interface UpdateKycBody {
  status: KycStatus;
  source?: KycStatusSource;
  actor?: string | null;
  reviewerRole?: string | null;
  reason?: string | null;
  providerReference?: string | null;
  evidenceRefs?: KycEvidenceReference[];
  idempotencyKey?: string | null;
  expiresAt?: number | null;
}

interface RecordKycDecisionBody {
  status: KycStatus;
  reason: string;
  reviewerRole?: string;
  providerReference?: string | null;
  evidenceRefs: KycEvidenceReference[];
  idempotencyKey?: string;
  expiresAt?: number | null;
  source?: KycStatusSource;
}

interface KycProfileResponse extends UserProfileResponse {
  kyc: KycRecord;
  audit: KycAuditEntry[];
}

@Controller('auth')
export class AuthController {
  constructor(
    private readonly authService: AuthService,
    private readonly kycService: KycService,
    private readonly sessions: SessionService,
  ) {}

  @Post('challenge')
  @RateLimit({ type: 'auth' })
  @HttpCode(HttpStatus.OK)
  async challenge(@Body() dto: ChallengeDto): Promise<ChallengeResponse> {
    return this.authService.generateChallenge(dto.address);
  }

  @Post('verify')
  @RateLimit({ type: 'auth' })
  @HttpCode(HttpStatus.OK)
  async verify(@Body() dto: VerifySignatureDto): Promise<AuthTokenResponse> {
    return this.authService.verifySignature(dto);
  }

  @Post('refresh')
  @RateLimit({ type: 'auth' })
  @HttpCode(HttpStatus.OK)
  async refresh(@Body() dto: RefreshTokenDto): Promise<AuthTokenResponse> {
    return this.authService.refreshToken(dto.refreshToken);
  }

  /** Sign out everywhere: bump the wallet epoch so every older token is stale. */
  @Post('logout')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async logout(@Req() req: AuthenticatedRequest): Promise<{ revoked: true }> {
    await this.sessions.revokeAll(req.user.walletAddress, req.user, 'logout');
    return { revoked: true };
  }

  /**
   * Revokes all sessions of another wallet. Restricted to the owner or a
   * bearer of `auth:sessions:revoke`; enforced again in the service so a new
   * route cannot accidentally bypass the rule.
   */
  @Post('sessions/revoke/:address')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async revokeSessions(
    @Param('address') address: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ address: string; sessionVersion: number }> {
    if (!canRevokeSessions(req.user, address)) {
      throw new ForbiddenException('You may only revoke your own sessions');
    }
    const sessionVersion = await this.sessions.revokeAll(address, req.user, 'admin revocation');
    return { address, sessionVersion };
  }

  /**
   * Trigger security-event-driven session invalidation (#721).
   * Supports self-service containment (`KEY_COMPROMISE`, `SUSPICIOUS_ACTIVITY`)
   * on the caller's own wallet and full security-event invalidation for
   * authorized operators. Enforced in both controller and service.
   */
  @Post('sessions/security-event')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async triggerSecurityEventInvalidation(
    @Body() body: SecurityEventInvalidationInput,
    @Req() req: AuthenticatedRequest,
  ): Promise<SecurityEventInvalidationRecord> {
    if (!canTriggerSecurityInvalidation(req.user, body?.targetAddress, body?.eventType)) {
      throw new ForbiddenException(
        `Not authorized to trigger ${String(body?.eventType)} session invalidation`,
      );
    }
    return this.sessions.invalidateOnSecurityEvent(body, req.user);
  }

  /**
   * Inspect security-event session invalidation history for a wallet (#721).
   * Restricted to the wallet owner or authorized session-revocation operators.
   */
  @Get('sessions/security-events/:address')
  @UseGuards(JwtAuthGuard)
  getSecurityEventHistory(
    @Param('address') address: string,
    @Req() req: AuthenticatedRequest,
  ): SecurityEventInvalidationRecord[] {
    if (!canRevokeSessions(req.user, address)) {
      throw new ForbiddenException('You may only inspect security invalidation history for your own wallet');
    }
    return this.sessions.getSecurityInvalidationHistory(address, req.user);
  }

  @Get('profile')
  @UseGuards(JwtAuthGuard)
  async profile(@Req() req: AuthenticatedRequest): Promise<KycProfileResponse> {
    const base = await this.authService.getProfile(req.user.walletAddress);
    const kyc = await this.kycService.getFullStatus(req.user.walletAddress);
    const audit = await this.kycService.listAudit(req.user.walletAddress, 50);
    return { ...base, kyc, audit };
  }

  private hasKycReviewerAuthority(user: AuthenticatedRequest['user']): boolean {
    const adminKey = process.env.STELLAR_PUBLIC_KEY;
    if (adminKey && user?.walletAddress === adminKey) {
      return true;
    }
    if (user?.permissions?.includes(Permission.APPROVE_INVESTOR)) {
      return true;
    }
    return (user?.roles ?? []).some((role) =>
      (RolePermissions[role as Role] ?? []).includes(Permission.APPROVE_INVESTOR),
    );
  }

  @Get('kyc/:address')
  @UseGuards(JwtAuthGuard)
  async getKyc(@Param('address') address: string): Promise<{ record: KycRecord; audit: KycAuditEntry[] }> {
    const record = await this.kycService.getFullStatus(address);
    if (!record) throw new NotFoundException('No KYC record found for this address');
    const audit = await this.kycService.listAudit(address, 100);
    return { record, audit };
  }

  @Get('kyc/:address/history')
  @UseGuards(JwtAuthGuard)
  async getKycHistory(
    @Param('address') address: string,
    @Req() req: AuthenticatedRequest,
    @Query('status') status?: KycStatus,
    @Query('reviewer') reviewer?: string,
    @Query('limit') limit?: string,
  ): Promise<KycDecisionHistoryResponse> {
    if (req.user?.walletAddress !== address && !this.hasKycReviewerAuthority(req.user)) {
      throw new ForbiddenException('You are not authorized to view KYC decision history for this wallet');
    }
    return this.kycService.getDecisionHistory(address, {
      status,
      reviewer,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @Get('kyc/:address/provenance')
  @UseGuards(JwtAuthGuard)
  async verifyKycProvenance(
    @Param('address') address: string,
    @Req() req: AuthenticatedRequest,
  ): Promise<KycProvenanceVerificationResult> {
    if (req.user?.walletAddress !== address && !this.hasKycReviewerAuthority(req.user)) {
      throw new ForbiddenException('You are not authorized to verify KYC provenance for this wallet');
    }
    return this.kycService.verifyDecisionProvenance(address);
  }

  @Post('kyc/:address/decisions')
  @UseGuards(JwtAuthGuard)
  @HttpCode(HttpStatus.OK)
  async recordKycDecision(
    @Param('address') address: string,
    @Body() body: RecordKycDecisionBody,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ record: KycRecord; entry: KycAuditEntry; isNew: boolean }> {
    const authorized = this.hasKycReviewerAuthority(req.user);
    if (!authorized) {
      throw new ForbiddenException('Reviewer lacks approve_investor permission to record KYC decisions');
    }
    const result = await this.kycService.recordDecision({
      address,
      toStatus: body.status,
      reviewerAddress: req.user.walletAddress,
      reviewerRole: body.reviewerRole,
      reason: body.reason,
      evidenceRefs: body.evidenceRefs,
      providerReference: body.providerReference ?? null,
      expiresAt: body.expiresAt ?? null,
      idempotencyKey: body.idempotencyKey,
      source: body.source ?? 'admin',
      hasReviewerPermission: authorized,
    });
    if (
      (body.status === KycStatus.REJECTED || body.status === KycStatus.EXPIRED) &&
      typeof this.sessions.invalidateOnSecurityEvent === 'function'
    ) {
      const entryId = result?.entry?.id ?? `${address.toLowerCase()}:${body.status}`;
      await this.sessions.invalidateOnSecurityEvent(
        {
          eventId: `kyc-revoked:${entryId}`,
          eventType: 'KYC_REVOKED',
          targetAddress: address,
          scope: 'all_sessions',
          reason: body.reason ?? `KYC status transitioned to ${body.status}`,
        },
        SYSTEM_SECURITY_ACTOR,
      );
    }
    return result;
  }

  @Post('kyc/:address')
  @UseGuards(JwtAuthGuard)
  async updateKyc(
    @Param('address') address: string,
    @Body() body: UpdateKycBody,
    @Req() req: AuthenticatedRequest,
  ): Promise<{ record: KycRecord; entry: KycAuditEntry; isNew: boolean }> {
    const actor = body.actor ?? req.user.walletAddress;
    const result = await this.kycService.transitionStatus(address, body.status, {
      source: body.source ?? 'admin',
      actor,
      reviewerRole: body.reviewerRole ?? null,
      reason: body.reason ?? null,
      providerReference: body.providerReference ?? null,
      evidenceRefs: body.evidenceRefs,
      idempotencyKey: body.idempotencyKey ?? null,
      expiresAt: body.expiresAt ?? null,
    });

    // Revoking or expiring KYC invalidates active sessions (#721) so stale
    // JWT `kycStatus` claims cannot bypass compliance gates until token expiry.
    if (
      (body.status === KycStatus.REJECTED || body.status === KycStatus.EXPIRED) &&
      typeof this.sessions.invalidateOnSecurityEvent === 'function'
    ) {
      const entryId = result?.entry?.id ?? `${address.toLowerCase()}:${body.status}`;
      await this.sessions.invalidateOnSecurityEvent(
        {
          eventId: `kyc-revoked:${entryId}`,
          eventType: 'KYC_REVOKED',
          targetAddress: address,
          scope: 'all_sessions',
          reason: body.reason ?? `KYC status transitioned to ${body.status}`,
        },
        SYSTEM_SECURITY_ACTOR,
      );
    }

    return result;
  }
}
