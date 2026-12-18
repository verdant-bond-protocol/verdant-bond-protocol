import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, APP_GUARD } from '@nestjs/core';
import { CommonModule } from './common/common.module';
import { BondsModule } from './bonds/bonds.module';
import { ProjectsModule } from './projects/projects.module';
import { OracleModule } from './oracle/oracle.module';
import { MarketplaceModule } from './marketplace/marketplace.module';
import { AuthModule } from './auth/auth.module';
import { PortfolioModule } from './portfolio/portfolio.module';
import { StellarModule } from './stellar/stellar.module';
import { SeedModule } from './seed/seed.module';
import { ConfigModule } from './config/config.module';
import { ValuationModule } from './valuation/valuation.module';
import { WorkersModule } from './workers/workers.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { ExportsModule } from './exports/exports.module';
import { ComplianceModule } from './compliance/compliance.module';
import { AuditModule } from './audit/audit.module';
import { BondLifecycleAuditModule } from './audit/bond-lifecycle-audit.module';
import { RecoveryModule } from './recovery/recovery.module';
import { MigrationSafetyModule } from './migrations/migration-safety.module';
import { ImpersonationModule } from './impersonation/impersonation.module';
import { InvitationsModule } from './invitations/invitations.module';
import { FailuresModule } from './failures/failures.module';
import { NotificationsModule } from './notifications/notifications.module';
import { FeesModule } from './fees/fees.module';
import { AuthorizationsModule } from './authorizations/authorizations.module';
import { StatusModule } from './status/status.module';
import { Rfc7807ExceptionFilter } from './common/filters/rfc7807-exception.filter';
import { RequestLoggingInterceptor } from './common/interceptors/request-logging.interceptor';
import { TelemetryInterceptor } from './common/interceptors/telemetry.interceptor';
import { RateLimitGuard } from './common/guards/rate-limit.guard';
import { QuotaGuard } from './common/guards/quota.guard';
import { AuditInterceptor } from './common/interceptors/audit.interceptor';
import { IdempotencyInterceptor } from './common/interceptors/idempotency.interceptor';
import { OpsModule } from './ops/ops.module';
import { PolicyModule } from './policy/policy.module';
import { LedgerModule } from './ledger/ledger.module';
import { RiskModule } from './common/risk/risk.module';
import { HealthModule } from './health/health.module';
import { ImportsModule } from './imports/imports.module';
import { ResilienceModule } from './resilience/resilience.module';
import { CorrelationIdInterceptor } from './common/interceptors/correlation-id.interceptor';

@Module({
  imports: [
    CommonModule,
    ConfigModule,
    BondsModule,
    OpsModule,
    ProjectsModule,
    OracleModule,
    MarketplaceModule,
    AuthModule,
    PortfolioModule,
    StellarModule,
    SeedModule,
    ValuationModule,
    WorkersModule,
    ReconciliationModule,
    ExportsModule,
    ComplianceModule,
    AuditModule,
    BondLifecycleAuditModule,
    LedgerModule,
    RecoveryModule,
    MigrationSafetyModule,
    ImpersonationModule,
    InvitationsModule,
    FailuresModule,
    NotificationsModule,
    FeesModule,
    AuthorizationsModule,
    StatusModule,
    HealthModule,
    PolicyModule,
    RiskModule,
    ImportsModule,
    ResilienceModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: Rfc7807ExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: RequestLoggingInterceptor },
    { provide: APP_INTERCEPTOR, useClass: TelemetryInterceptor },
    { provide: APP_INTERCEPTOR, useClass: AuditInterceptor },
    { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
    { provide: APP_INTERCEPTOR, useClass: CorrelationIdInterceptor },
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: QuotaGuard },
  ],
})
export class AppModule {}
