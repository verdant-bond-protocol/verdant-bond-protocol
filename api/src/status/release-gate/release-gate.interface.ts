import { Permission, Role } from '../../auth/rbac';
import { ReleaseReadinessReport } from '../../migrations/release-readiness';
import type { RecoveryEvidenceReport } from '../../release/recovery-evidence';
import type { SchemaDriftReport } from '../../common/contracts/event-schema-drift';

export const SUPPORTED_CONTRACT_SCHEMA_VERSION = 1;
export const SUPPORTED_API_SCHEMA_VERSION = 1;

export type ContractTarget =
  | 'bond-issuer'
  | 'coupon-engine'
  | 'oracle-consumer'
  | 'dex-router'
  | 'governance'
  | 'credit-retirement'
  | 'project-registry';

export enum ReleaseGateStatus {
  COMPATIBLE = 'COMPATIBLE',
  INCOMPATIBLE = 'INCOMPATIBLE',
  MIGRATION_ACTIVE = 'MIGRATION_ACTIVE',
  BYPASSED = 'BYPASSED',
}

export interface InterfaceCheckResult {
  method: string;
  expectedArgs: number;
  compatible: boolean;
  error?: string;
}

export interface StorageFixtureValidationResult {
  verified: boolean;
  fixtureCount: number;
  keysChecked: string[];
  mismatches: string[];
}

export interface ContractCompatibilityReport {
  contract: ContractTarget;
  address: string;
  deployedSchemaVersion: number;
  expectedSchemaVersion: number;
  isVersionCompatible: boolean;
  interfaceChecks: InterfaceCheckResult[];
  migrationWindowActive: boolean;
  storageKeyVerified: boolean;
  status: 'COMPATIBLE' | 'INCOMPATIBLE' | 'MIGRATION_REQUIRED';
  violations: string[];
}

export interface ReleaseGateBypassInfo {
  bypassed: boolean;
  reason?: string;
  bypassedBy?: string;
  expiresAt?: string;
  overriddenViolations?: string[];
}

export interface ReleaseGateEvaluation {
  gateStatus: ReleaseGateStatus;
  evaluatedAt: string;
  schemaVersion: number;
  overallCompatible: boolean;
  contracts: Record<ContractTarget, ContractCompatibilityReport>;
  storageValidation: StorageFixtureValidationResult;
  activeMigrations: string[];
  violations: string[];
  rollbackRecommendations: string[];
  bypass?: ReleaseGateBypassInfo;
}

/** Unified release readiness verdict (#737). */
export type ReleaseReadinessDecision = 'GO' | 'NO_GO' | 'GO_WITH_BYPASS';

export type ReleaseReadinessCheckCategory =
  | 'contract_schema'
  | 'storage_fixtures'
  | 'migration_readiness'
  | 'protocol_state'
  | 'recovery_evidence'
  | 'event_schema';

export type ReleaseReadinessCheckStatus = 'PASS' | 'FAIL' | 'WARN' | 'SKIPPED';

export interface ReleaseReadinessCheck {
  id: string;
  category: ReleaseReadinessCheckCategory;
  status: ReleaseReadinessCheckStatus;
  blocking: boolean;
  attempts: number;
  durationMs: number;
  detail: string;
  remediation?: string;
}

export interface ReleaseReadinessRollbackStep {
  order: number;
  target: string;
  action: string;
}

export interface ReleaseGateActor {
  walletAddress?: string;
  roles?: string[];
  permissions?: string[];
  isAdmin?: boolean;
}

export interface ReleaseReadinessGateOptions {
  forceRefresh?: boolean;
  /** Maximum retries on transient Soroban RPC errors per contract (default: 2, max: 5). */
  maxRpcRetries?: number;
  /** Delay between RPC retries in ms (default: 0). */
  retryDelayMs?: number;
  /** Explicit migration ids in apply order to include in readiness check. */
  releaseMigrationIds?: string[];
  /** Override migration dry-run freshness window in ms. */
  maxDryRunAgeMs?: number;
  /** Override recovery evidence freshness window in ms (#688, default 7 days). */
  maxEvidenceAgeMs?: number;
  /** Require explicit actor authorization even for non-forced evaluations. */
  requireAuth?: boolean;
}

export interface ReleaseReadinessHistoryEntry {
  evaluatedAt: string;
  decision: ReleaseReadinessDecision;
  gateStatus: ReleaseGateStatus;
  blockingCount: number;
  warningCount: number;
  bypassed: boolean;
  actorAddress?: string;
  auditDigest: string;
}

export interface ReleaseReadinessGateReport {
  decision: ReleaseReadinessDecision;
  gateStatus: ReleaseGateStatus;
  evaluatedAt: string;
  checks: ReleaseReadinessCheck[];
  blockingFailures: ReleaseReadinessCheck[];
  warnings: ReleaseReadinessCheck[];
  contractEvaluation: ReleaseGateEvaluation;
  migrationReadiness?: ReleaseReadinessReport;
  /** Present when RecoveryEvidenceService is wired (#688). */
  recoveryEvidence?: RecoveryEvidenceReport;
  /** Static event schema drift vs. committed baseline (#541). */
  eventSchemaDrift?: SchemaDriftReport;
  rollbackPlan: ReleaseReadinessRollbackStep[];
  bypass?: ReleaseGateBypassInfo;
  auditDigest: string;
}

/**
 * Service-layer authorization check for privileged release gate actions (#737).
 */
export function canManageReleaseGate(actor?: ReleaseGateActor): boolean {
  if (!actor) return false;
  if (actor.isAdmin === true) return true;
  const permissions = actor.permissions ?? [];
  const roles = actor.roles ?? [];
  return (
    permissions.includes(Permission.MANAGE_INCIDENTS) ||
    roles.includes(Role.MAINTAINER) ||
    roles.includes('admin')
  );
}
