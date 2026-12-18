import { ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { createHash } from 'crypto';
import { stableStringify } from '../audit/audit.canonical';
import {
  DeploymentStep,
  verifyDeploymentRollbackPlan,
} from '../common/services/deployment-verification.service';
import { RecoveryService, DEFAULT_STUCK_AFTER_MS } from './recovery.service';

export type RollbackVerificationStatus = 'CLEAN' | 'PARTIAL_REPAIR_REQUIRED' | 'CRITICAL_MISMATCH';

export interface RecordRepairAdvice {
  recordId: string;
  component: string;
  issueType: string;
  description: string;
  suggestedAction: string;
}

export interface RollbackVerificationReport {
  overallStatus: RollbackVerificationStatus;
  isReadOnly: boolean;
  timestamp: string;
  checkedComponents: string[];
  recordsRequiringRepair: RecordRepairAdvice[];
  summaryText: string;
}

export interface ContractRollbackStateCheck {
  contractId: string;
  expectedWasmHash: string;
  actualWasmHash: string;
  /** Remaining Soroban TTL ledgers on instance/persistent storage; 0 means archived. */
  ttlLedgersRemaining?: number;
  /** Minimum safe TTL ledgers post-rollback (default: 17_280 ~ 24h at 5s/ledger). */
  minSafeTtlLedgers?: number;
}

export interface RollbackVerificationInput {
  targetVersion: string;
  bondRecords?: Array<{ id: number; status: string; totalIssued: bigint; holderCount: number }>;
  jobRecords?: Array<{ id: string; type: string; status: string; lastStepId: string; interruptedMs: number }>;
  externalRefRecords?: Array<{ id: string; url: string; verified: boolean }>;
  /** Optional deployment step history verified via verifyDeploymentRollbackPlan (#725). */
  deploymentSteps?: DeploymentStep[];
  /** Optional Soroban contract Wasm hash and state archival TTL checks (#725). */
  contractStates?: ContractRollbackStateCheck[];
  /** Optional operator allowlist enforced on deploymentSteps. */
  authorizedOperators?: string[];
  /** Optional client idempotency key for safe retry caching. */
  verificationId?: string;
}

export interface AuthorizedRollbackVerificationReport extends RollbackVerificationReport {
  verificationId: string;
  reportDigest: string;
  replayed: boolean;
}

const DEFAULT_MIN_SAFE_TTL_LEDGERS = 17_280;
const ALLOWED_ROLLBACK_VERIFIER_ROLES = new Set(['MAINTAINER', 'ADMIN']);
const CRITICAL_ISSUE_TYPES = new Set([
  'CORRUPTED_BOND_STATE',
  'WASM_HASH_MISMATCH',
  'DEPLOYMENT_ROLLBACK_INVALID',
]);
const MAX_VERIFICATION_CACHE_ENTRIES = 500;

interface CachedVerificationEntry {
  fingerprint: string;
  report: AuthorizedRollbackVerificationReport;
}

@Injectable()
export class RollbackVerificationService {
  private readonly logger = new Logger(RollbackVerificationService.name);
  private readonly verificationCache = new Map<string, CachedVerificationEntry>();

  constructor(private readonly recoveryService?: RecoveryService) {}

  /**
   * Read-only post-rollback verification across user state, background jobs,
   * external references, optional deployment step chains, and Soroban contract states.
   *
   * Time:  O(B + J + D + E + S + C) linear single-pass with O(1) Set deduplication.
   * Space: O(R) where R is total records requiring repair.
   */
  verifyRollback(input: RollbackVerificationInput): RollbackVerificationReport {
    const checkedComponents = ['user_facing_state', 'background_jobs', 'external_references', 'partial_operations'];
    if (input.deploymentSteps) checkedComponents.push('deployment_plan');
    if (input.contractStates) checkedComponents.push('soroban_contracts');

    const recordsRequiringRepair: RecordRepairAdvice[] = [];
    const seenRecordIds = new Set<string>();

    const recordAdvice = (advice: RecordRepairAdvice): void => {
      if (!seenRecordIds.has(advice.recordId)) {
        seenRecordIds.add(advice.recordId);
        recordsRequiringRepair.push(advice);
      }
    };

    // 1. User-facing state verification — O(B)
    if (input.bondRecords) {
      for (const bond of input.bondRecords) {
        if (bond.status === 'INVALID_STATE' || bond.totalIssued < BigInt(0)) {
          recordAdvice({
            recordId: `bond_${bond.id}`,
            component: 'user_facing_state',
            issueType: 'CORRUPTED_BOND_STATE',
            description: `Bond ${bond.id} has invalid status '${bond.status}' or negative total issued (${bond.totalIssued}).`,
            suggestedAction: `Run repair script 'npm run reindex-holders' to recalculate holder distribution for bond ${bond.id}.`,
          });
        }
      }
    }

    // 2. Background jobs & pending operation verification — O(J)
    if (input.jobRecords) {
      for (const job of input.jobRecords) {
        if (job.status === 'INTERRUPTED' || job.interruptedMs > DEFAULT_STUCK_AFTER_MS) {
          recordAdvice({
            recordId: `job_${job.id}`,
            component: 'background_jobs',
            issueType: 'INTERRUPTED_JOB',
            description: `Background operation ${job.id} (${job.type}) was interrupted at step ${job.lastStepId} for ${Math.round(job.interruptedMs / 1000)}s.`,
            suggestedAction: `Resume operation via 'RecoveryService.resume("${job.id}")' or mark abandoned if stale.`,
          });
        }
      }
    }

    // Also check active RecoveryService diagnostics if injected — O(D) with O(1) Set dedup
    if (this.recoveryService) {
      const diagnostics = this.recoveryService.getDiagnostics();
      for (const diag of diagnostics) {
        recordAdvice({
          recordId: `job_${diag.operationId}`,
          component: 'background_jobs',
          issueType: 'STUCK_RECOVERY_OPERATION',
          description: `Recovery operation ${diag.operationId} sitting in state ${diag.status} at step ${diag.stepId}.`,
          suggestedAction: `Inspect recovery runbook or resume using operationId '${diag.operationId}'.`,
        });
      }
    }

    // 3. External reference & IPFS verification — O(E)
    if (input.externalRefRecords) {
      for (const ref of input.externalRefRecords) {
        if (!ref.verified) {
          recordAdvice({
            recordId: `ext_ref_${ref.id}`,
            component: 'external_references',
            issueType: 'UNVERIFIED_REFERENCE',
            description: `External reference ${ref.id} (${ref.url}) could not be verified post-rollback.`,
            suggestedAction: `Re-pin IPFS reference or update gateway configuration.`,
          });
        }
      }
    }

    // 4. Deployment step plan verification (#725) — O(S)
    if (input.deploymentSteps) {
      const planReport = verifyDeploymentRollbackPlan(input.deploymentSteps, {
        authorizedOperators: input.authorizedOperators,
        verificationId: input.verificationId,
      });
      for (const issue of planReport.issues) {
        recordAdvice({
          recordId: `deploy_${issue.stepId}_${issue.code}`,
          component: 'deployment_plan',
          issueType: 'DEPLOYMENT_ROLLBACK_INVALID',
          description: issue.message,
          suggestedAction:
            issue.code === 'MISSING_AUTHORIZATION' || issue.code === 'UNAUTHORIZED_OPERATOR'
              ? 'Obtain signed rollback authorization from an authorized governance maintainer before re-running.'
              : 'Inspect deployment step history and ensure target version and Soroban Wasm hash match the prior deployed release.',
        });
      }
    }

    // 5. Soroban contract Wasm hash & State Archival TTL verification (#725) — O(C)
    if (input.contractStates) {
      for (const contract of input.contractStates) {
        if (contract.expectedWasmHash.toLowerCase() !== contract.actualWasmHash.toLowerCase()) {
          recordAdvice({
            recordId: `contract_wasm_${contract.contractId}`,
            component: 'soroban_contracts',
            issueType: 'WASM_HASH_MISMATCH',
            description: `Contract ${contract.contractId} active Wasm hash (${contract.actualWasmHash}) does not match expected rollback target (${contract.expectedWasmHash}).`,
            suggestedAction: `Invoke governance-approved update_current_contract with verified Wasm hash ${contract.expectedWasmHash}.`,
          });
        }
        if (contract.ttlLedgersRemaining !== undefined) {
          const minSafe = contract.minSafeTtlLedgers ?? DEFAULT_MIN_SAFE_TTL_LEDGERS;
          if (contract.ttlLedgersRemaining <= 0) {
            recordAdvice({
              recordId: `contract_ttl_${contract.contractId}`,
              component: 'soroban_contracts',
              issueType: 'ARCHIVED_CONTRACT_STATE',
              description: `Contract ${contract.contractId} instance/persistent storage TTL expired (archived on Stellar ledger).`,
              suggestedAction: `Run simulateTransaction to populate Protocol 23 automatic restore lists (or submit standalone RestoreFootprintOp / ExtendFootprintTTLOp) before resuming contract traffic.`,
            });
          } else if (contract.ttlLedgersRemaining < minSafe) {
            recordAdvice({
              recordId: `contract_ttl_${contract.contractId}`,
              component: 'soroban_contracts',
              issueType: 'TTL_ARCHIVAL_RISK',
              description: `Contract ${contract.contractId} TTL (${contract.ttlLedgersRemaining} ledgers) is below safety floor (${minSafe} ledgers).`,
              suggestedAction: `Extend contract instance and persistent storage TTL via extend_ttl / ExtendFootprintTTLOp before promoting traffic.`,
            });
          }
        }
      }
    }

    // Determine overall status — O(R)
    let overallStatus: RollbackVerificationStatus = 'CLEAN';
    if (recordsRequiringRepair.some((r) => CRITICAL_ISSUE_TYPES.has(r.issueType))) {
      overallStatus = 'CRITICAL_MISMATCH';
    } else if (recordsRequiringRepair.length > 0) {
      overallStatus = 'PARTIAL_REPAIR_REQUIRED';
    }

    const summaryText =
      overallStatus === 'CLEAN'
        ? `Rollback verification to version ${input.targetVersion} completed cleanly. All user states, background jobs, and external references are consistent.`
        : `Rollback verification to version ${input.targetVersion} detected ${recordsRequiringRepair.length} record(s) requiring maintenance (${overallStatus}).`;

    this.logger.log(
      `Rollback verification result: ${overallStatus} (${recordsRequiringRepair.length} repair actions required)`,
    );

    return {
      overallStatus,
      isReadOnly: true, // Read-only by default
      timestamp: new Date().toISOString(),
      checkedComponents,
      recordsRequiringRepair,
      summaryText,
    };
  }

  /**
   * Authorized & idempotent rollback verification entrypoint (#725).
   * Enforces role authorization, computes deterministic report digest, and replays
   * matching `verificationId` retries in O(1) while rejecting conflicting payloads.
   */
  verifyRollbackAuthorized(
    input: RollbackVerificationInput,
    actor: { role: string; address?: string },
  ): AuthorizedRollbackVerificationReport {
    const role = typeof actor?.role === 'string' ? actor.role.trim().toUpperCase() : '';
    if (!ALLOWED_ROLLBACK_VERIFIER_ROLES.has(role)) {
      throw new ForbiddenException(
        'Only MAINTAINER or ADMIN roles are authorized to run deployment rollback verification',
      );
    }

    const requestFingerprint = this.computeInputFingerprint(input);
    const verificationId = input.verificationId?.trim() || `rbv_${requestFingerprint.slice(0, 16)}`;

    if (input.verificationId) {
      const cached = this.verificationCache.get(verificationId);
      if (cached) {
        if (cached.fingerprint !== requestFingerprint) {
          throw new ConflictException(
            `verificationId ${verificationId} was already used for a different rollback verification payload`,
          );
        }
        return {
          ...cached.report,
          checkedComponents: [...cached.report.checkedComponents],
          recordsRequiringRepair: cached.report.recordsRequiringRepair.map((r) => ({ ...r })),
          replayed: true,
        };
      }
    }

    const base = this.verifyRollback(input);
    const reportDigest = createHash('sha256')
      .update(
        stableStringify({
          overallStatus: base.overallStatus,
          checkedComponents: base.checkedComponents,
          recordsRequiringRepair: base.recordsRequiringRepair,
        }),
      )
      .digest('hex');

    const fullReport: AuthorizedRollbackVerificationReport = {
      ...base,
      verificationId,
      reportDigest,
      replayed: false,
    };

    if (input.verificationId) {
      this.verificationCache.set(verificationId, {
        fingerprint: requestFingerprint,
        report: {
          ...fullReport,
          checkedComponents: [...fullReport.checkedComponents],
          recordsRequiringRepair: fullReport.recordsRequiringRepair.map((r) => ({ ...r })),
        },
      });
      if (this.verificationCache.size > MAX_VERIFICATION_CACHE_ENTRIES) {
        const oldestKey = this.verificationCache.keys().next().value as string;
        this.verificationCache.delete(oldestKey);
      }
    }

    return fullReport;
  }

  private computeInputFingerprint(input: RollbackVerificationInput): string {
    const jsonSafe = (value: unknown): unknown => {
      if (typeof value === 'bigint') return value.toString();
      if (Array.isArray(value)) return value.map(jsonSafe);
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, jsonSafe(v)]));
      }
      return value;
    };
    return createHash('sha256').update(stableStringify(jsonSafe(input))).digest('hex');
  }
}
