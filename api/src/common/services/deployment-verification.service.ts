import { createHash } from 'crypto';
import { stableStringify } from '../../audit/audit.canonical';

export interface DeploymentStep {
  id: string;
  version: string;
  status: 'deployed' | 'failed' | 'rolled_back';
  rollbackTo?: string;
  authorizedBy?: string;
  /** Optional 64-hex Soroban Wasm hash (BytesN<32>) uploaded to the Stellar ledger. */
  wasmHash?: string;
  /** Optional target 64-hex Soroban Wasm hash to restore via update_current_contract. */
  rollbackWasmHash?: string;
  /** Optional persistent/instance storage schema version for compatibility checks. */
  schemaVersion?: number;
  /** Explicit flag attesting that storage schema is backward-compatible across rollback. */
  schemaBackwardCompatible?: boolean;
  /** Optional governance multisig approver addresses (e.g., 3-of-5 quorum). */
  approvers?: string[];
  /** Optional retry attempt counter for idempotent re-verification tracking. */
  retryAttempt?: number;
}

export interface RollbackVerification {
  valid: boolean;
  errors: string[];
}

export type DeploymentRollbackIssueCode =
  | 'EMPTY_PLAN'
  | 'DUPLICATE_STEP_ID'
  | 'MISSING_VERSION'
  | 'NO_DEPLOYED_TARGET'
  | 'TARGET_VERSION_MISMATCH'
  | 'SELF_ROLLBACK_FORBIDDEN'
  | 'MISSING_AUTHORIZATION'
  | 'UNAUTHORIZED_OPERATOR'
  | 'INSUFFICIENT_APPROVALS'
  | 'INVALID_WASM_HASH'
  | 'WASM_HASH_MISMATCH'
  | 'WASM_NOT_ON_LEDGER'
  | 'SCHEMA_INCOMPATIBLE'
  | 'TRANSIENT_PROBE_FAILURE';

export interface DeploymentRollbackIssue {
  code: DeploymentRollbackIssueCode;
  stepId: string;
  message: string;
  retryable: boolean;
}

export interface DeploymentRollbackOptions {
  /** Optional allowlist of authorized operator addresses / identities. */
  authorizedOperators?: ReadonlySet<string> | string[];
  /** Optional set of 64-hex Soroban Wasm hashes verified as present on ledger. */
  availableWasmHashes?: ReadonlySet<string> | string[];
  /** Minimum distinct authorized approvers required (e.g. 3 for 3-of-5 governance multisig). */
  minRequiredApprovals?: number;
  /** Optional client verification id for retry tracing. */
  verificationId?: string;
}

export interface DeploymentRollbackPlanReport extends RollbackVerification {
  verificationId: string;
  isReadOnly: true;
  /** Deterministic SHA-256 digest over canonical step history for idempotent retries. */
  planDigest: string;
  /** True only when verification failed solely due to retryable transient probes. */
  retryable: boolean;
  checkedSteps: number;
  rollbackCount: number;
  issues: DeploymentRollbackIssue[];
}

export interface RollbackLedgerProbe {
  /** Checks whether a pre-uploaded Soroban Wasm hash is currently live on the ledger. */
  isWasmHashOnLedger?: (wasmHash: string) => Promise<boolean>;
  /** Max retry attempts for transient probe errors (default: 2). */
  maxProbeRetries?: number;
}

const HEX_64 = /^[0-9a-fA-F]{64}$/;

/**
 * Verifies deployment step history and rollback safety invariants.
 * Preserves the legacy `{ valid, errors }` contract while running in O(N) time and O(N) space.
 */
export function verifyRollback(steps: DeploymentStep[]): RollbackVerification {
  const report = verifyDeploymentRollbackPlan(steps);
  return { valid: report.valid, errors: report.errors };
}

/**
 * Full single-pass deployment rollback verification (#725).
 *
 * Enforces:
 * - Non-empty step list, unique step IDs, non-empty versions.
 * - Every `failed` or `rolled_back` step targets the immediately preceding `deployed` step
 *   and never rolls back to itself.
 * - Explicit operator authorization (+ optional allowlist & governance multisig quorum).
 * - Soroban Wasm hash format, target-hash match, and ledger availability (matching
 *   `env.deployer().update_current_contract(ContractExecutable::Wasm(hash))` invariants).
 * - Persistent/instance storage schema compatibility across rollback.
 *
 * Time:  O(N + A + W) where N = steps, A = total approvers, W = availableWasmHashes size.
 * Space: O(N + W).
 */
export function verifyDeploymentRollbackPlan(
  steps: DeploymentStep[],
  options: DeploymentRollbackOptions = {},
): DeploymentRollbackPlanReport {
  const issues: DeploymentRollbackIssue[] = [];
  const errors: string[] = [];

  const operatorSet = toOptionalSet(options.authorizedOperators);
  const ledgerWasmSet = toOptionalSet(options.availableWasmHashes, (h) => h.toLowerCase());
  const minApprovals = options.minRequiredApprovals ?? 0;

  const pushIssue = (issue: DeploymentRollbackIssue): void => {
    issues.push(issue);
    errors.push(issue.message);
  };

  if (!Array.isArray(steps) || steps.length === 0) {
    pushIssue({
      code: 'EMPTY_PLAN',
      stepId: '<none>',
      message: 'deployment step history must be a non-empty array',
      retryable: false,
    });
  } else {
    const seenIds = new Set<string>();
    let rollbackCount = 0;
    let lastDeployed: DeploymentStep | undefined;

    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      const stepLabel = step?.id || '<missing>';

      if (!step?.id || seenIds.has(step.id)) {
        pushIssue({
          code: 'DUPLICATE_STEP_ID',
          stepId: stepLabel,
          message: `duplicate deployment step: ${stepLabel}`,
          retryable: false,
        });
      } else {
        seenIds.add(step.id);
      }

      if (!step?.version || !step.version.trim()) {
        pushIssue({
          code: 'MISSING_VERSION',
          stepId: stepLabel,
          message: `deployment step ${stepLabel} is missing a version`,
          retryable: false,
        });
      }

      if (step?.wasmHash !== undefined && !HEX_64.test(step.wasmHash)) {
        pushIssue({
          code: 'INVALID_WASM_HASH',
          stepId: stepLabel,
          message: `step ${stepLabel} has invalid Soroban wasmHash (expected 64 hex chars)`,
          retryable: false,
        });
      }

      if (step?.status === 'deployed') {
        lastDeployed = step;
        continue;
      }

      if (step?.status === 'failed' || step?.status === 'rolled_back') {
        rollbackCount++;
        const immediatePrev = i > 0 ? steps[i - 1] : undefined;
        // For a `failed` step, the immediate predecessor must be `deployed`.
        // For a `rolled_back` step, it may immediately follow `deployed` or a `failed` step
        // and must target the most recent prior `deployed` release (`lastDeployed`).
        const targetCandidate =
          step.status === 'failed'
            ? immediatePrev?.status === 'deployed'
              ? immediatePrev
              : undefined
            : immediatePrev && (immediatePrev.status === 'deployed' || immediatePrev.status === 'failed')
              ? lastDeployed
              : undefined;

        if (!targetCandidate) {
          pushIssue({
            code: 'NO_DEPLOYED_TARGET',
            stepId: stepLabel,
            message: 'failed deployment has no deployed rollback target',
            retryable: false,
          });
        }

        if (step.rollbackTo && step.rollbackTo === step.version) {
          pushIssue({
            code: 'SELF_ROLLBACK_FORBIDDEN',
            stepId: stepLabel,
            message: `step ${stepLabel} cannot roll back to its own version (${step.version})`,
            retryable: false,
          });
        }

        if (step.rollbackTo !== targetCandidate?.version) {
          pushIssue({
            code: 'TARGET_VERSION_MISMATCH',
            stepId: stepLabel,
            message: 'rollback target does not match the previous deployed version',
            retryable: false,
          });
        }

        // Authorization path: explicit operator, optional allowlist, optional multisig quorum
        if (!step.authorizedBy || !step.authorizedBy.trim()) {
          pushIssue({
            code: 'MISSING_AUTHORIZATION',
            stepId: stepLabel,
            message: 'rollback authorization is missing',
            retryable: false,
          });
        } else if (operatorSet && !operatorSet.has(step.authorizedBy)) {
          pushIssue({
            code: 'UNAUTHORIZED_OPERATOR',
            stepId: stepLabel,
            message: `operator ${step.authorizedBy} is not authorized to approve rollback for step ${stepLabel}`,
            retryable: false,
          });
        }

        if (minApprovals > 0) {
          const validApprovers = new Set<string>();
          const candidateApprovers = step.approvers?.length
            ? step.approvers
            : step.authorizedBy
              ? [step.authorizedBy]
              : [];
          for (const approver of candidateApprovers) {
            if (approver && (!operatorSet || operatorSet.has(approver))) {
              validApprovers.add(approver);
            }
          }
          if (validApprovers.size < minApprovals) {
            pushIssue({
              code: 'INSUFFICIENT_APPROVALS',
              stepId: stepLabel,
              message: `rollback for step ${stepLabel} requires at least ${minApprovals} authorized approval(s), got ${validApprovers.size}`,
              retryable: false,
            });
          }
        }

        // Soroban Wasm hash continuity & ledger availability check
        if (step.rollbackWasmHash !== undefined) {
          if (!HEX_64.test(step.rollbackWasmHash)) {
            pushIssue({
              code: 'INVALID_WASM_HASH',
              stepId: stepLabel,
              message: `step ${stepLabel} has invalid rollbackWasmHash (expected 64 hex chars)`,
              retryable: false,
            });
          } else {
            if (
              targetCandidate?.wasmHash &&
              targetCandidate.wasmHash.toLowerCase() !== step.rollbackWasmHash.toLowerCase()
            ) {
              pushIssue({
                code: 'WASM_HASH_MISMATCH',
                stepId: stepLabel,
                message: `rollbackWasmHash for step ${stepLabel} does not match previous deployed wasmHash`,
                retryable: false,
              });
            }
            if (ledgerWasmSet && !ledgerWasmSet.has(step.rollbackWasmHash.toLowerCase())) {
              pushIssue({
                code: 'WASM_NOT_ON_LEDGER',
                stepId: stepLabel,
                message: `rollbackWasmHash ${step.rollbackWasmHash} is not uploaded on the Stellar ledger`,
                retryable: false,
              });
            }
          }
        }

        // Soroban persistent/instance storage schema compatibility check
        if (
          targetCandidate?.schemaVersion !== undefined &&
          step.schemaVersion !== undefined &&
          step.schemaVersion > targetCandidate.schemaVersion &&
          step.schemaBackwardCompatible !== true
        ) {
          pushIssue({
            code: 'SCHEMA_INCOMPATIBLE',
            stepId: stepLabel,
            message: `rolling back storage schema v${step.schemaVersion} to v${targetCandidate.schemaVersion} requires explicit schemaBackwardCompatible attestation`,
            retryable: false,
          });
        }
      }
    }

    const planDigest = computePlanDigest(steps);
    return {
      valid: issues.length === 0,
      errors,
      verificationId: options.verificationId?.trim() || `rbv_${planDigest.slice(0, 16)}`,
      isReadOnly: true,
      planDigest,
      retryable: false,
      checkedSteps: steps.length,
      rollbackCount,
      issues,
    };
  }

  const planDigest = computePlanDigest([]);
  return {
    valid: false,
    errors,
    verificationId: options.verificationId?.trim() || `rbv_${planDigest.slice(0, 16)}`,
    isReadOnly: true,
    planDigest,
    retryable: false,
    checkedSteps: 0,
    rollbackCount: 0,
    issues,
  };
}

/**
 * Async rollback verification with Soroban ledger Wasm availability probing and bounded retries (#725).
 * Separates hard integrity violations (`retryable: false`) from transient RPC probe errors (`retryable: true`).
 */
export async function verifyDeploymentRollbackWithProbes(
  steps: DeploymentStep[],
  probe: RollbackLedgerProbe,
  options: DeploymentRollbackOptions = {},
): Promise<DeploymentRollbackPlanReport> {
  const baseReport = verifyDeploymentRollbackPlan(steps, options);
  if (!probe.isWasmHashOnLedger || !Array.isArray(steps) || steps.length === 0) {
    return baseReport;
  }

  const maxRetries = Math.max(0, probe.maxProbeRetries ?? 2);
  const issues = [...baseReport.issues];
  const errors = [...baseReport.errors];

  // Collect unique target rollback Wasm hashes to avoid duplicate RPC calls — O(N)
  const hashesToProbe = new Map<string, string>();
  for (const step of steps) {
    if (
      (step.status === 'failed' || step.status === 'rolled_back') &&
      step.rollbackWasmHash &&
      HEX_64.test(step.rollbackWasmHash)
    ) {
      const normalized = step.rollbackWasmHash.toLowerCase();
      if (!hashesToProbe.has(normalized)) {
        hashesToProbe.set(normalized, step.id);
      }
    }
  }

  for (const [wasmHash, stepId] of hashesToProbe.entries()) {
    let resolved = false;
    let lastError: unknown;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const present = await probe.isWasmHashOnLedger(wasmHash);
        resolved = true;
        if (!present) {
          const msg = `rollbackWasmHash ${wasmHash} is not uploaded on the Stellar ledger`;
          issues.push({
            code: 'WASM_NOT_ON_LEDGER',
            stepId,
            message: msg,
            retryable: false,
          });
          errors.push(msg);
        }
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (!resolved) {
      const reason = lastError instanceof Error ? lastError.message : String(lastError);
      const msg = `Transient ledger probe failure verifying wasmHash ${wasmHash} after ${maxRetries + 1} attempt(s): ${reason}`;
      issues.push({
        code: 'TRANSIENT_PROBE_FAILURE',
        stepId,
        message: msg,
        retryable: true,
      });
      errors.push(msg);
    }
  }

  const hasHardFailure = issues.some((issue) => !issue.retryable);
  const hasRetryableFailure = issues.some((issue) => issue.retryable);

  return {
    ...baseReport,
    valid: issues.length === 0,
    errors,
    issues,
    retryable: !hasHardFailure && hasRetryableFailure,
  };
}

function toOptionalSet(
  values?: ReadonlySet<string> | string[],
  transform: (v: string) => string = (v) => v,
): Set<string> | null {
  if (!values) return null;
  const out = new Set<string>();
  for (const value of values) {
    out.add(transform(value));
  }
  return out;
}

function computePlanDigest(steps: DeploymentStep[]): string {
  const canonicalSteps = steps.map((step) => ({
    id: step?.id ?? '',
    version: step?.version ?? '',
    status: step?.status ?? '',
    rollbackTo: step?.rollbackTo ?? null,
    authorizedBy: step?.authorizedBy ?? null,
    wasmHash: step?.wasmHash?.toLowerCase() ?? null,
    rollbackWasmHash: step?.rollbackWasmHash?.toLowerCase() ?? null,
    schemaVersion: step?.schemaVersion ?? null,
    schemaBackwardCompatible: step?.schemaBackwardCompatible ?? null,
    approvers: step?.approvers ? [...new Set(step.approvers)].sort() : null,
  }));
  return createHash('sha256').update(stableStringify(canonicalSteps)).digest('hex');
}
