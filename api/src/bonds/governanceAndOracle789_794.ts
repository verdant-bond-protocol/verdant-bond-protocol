export interface ComplianceEvidenceRecord {
  evidenceId: string;
  bondId: string;
  archivedAtMs: number;
  retentionDays: number;
  immutable: boolean;
}

export interface RetentionCheckResult {
  evidenceId: string;
  eligibleForPurge: boolean;
  reason: "immutable" | "within_retention_window" | "eligible";
}

export function evaluateComplianceRetention(
  records: ComplianceEvidenceRecord[],
  nowMs: number,
): RetentionCheckResult[] {
  const MS_PER_DAY = 86_400_000;
  return records.map((r) => {
    if (r.immutable) {
      return { evidenceId: r.evidenceId, eligibleForPurge: false, reason: "immutable" };
    }
    const expiresAtMs = r.archivedAtMs + r.retentionDays * MS_PER_DAY;
    if (nowMs < expiresAtMs) {
      return { evidenceId: r.evidenceId, eligibleForPurge: false, reason: "within_retention_window" };
    }
    return { evidenceId: r.evidenceId, eligibleForPurge: true, reason: "eligible" };
  });
}

export interface ReleaseReadinessChecks {
  contractsBuilt: boolean;
  apiBreakingChangesReviewed: boolean;
  testsPassed: boolean;
  securityAuditSigned: boolean;
  rollbackPlanVerified: boolean;
}

export function evaluateReleaseReadinessGate(checks: ReleaseReadinessChecks): {
  ready: boolean;
  blockers: string[];
} {
  const blockers: string[] = [];
  if (!checks.contractsBuilt) blockers.push("contracts_not_built");
  if (!checks.apiBreakingChangesReviewed) blockers.push("api_breaking_changes_unreviewed");
  if (!checks.testsPassed) blockers.push("tests_failed");
  if (!checks.securityAuditSigned) blockers.push("security_audit_unsigned");
  if (!checks.rollbackPlanVerified) blockers.push("rollback_plan_unverified");
  return { ready: blockers.length === 0, blockers };
}

export interface CouponScheduleEntry {
  period: number;
  dueTimestampSec: number;
  amountStroops: bigint;
}

export function validateCouponScheduleMonotonicity(entries: CouponScheduleEntry[]): {
  valid: boolean;
  violations: string[];
} {
  const violations: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    if (entries[i].amountStroops <= 0n) {
      violations.push(`period_${entries[i].period}_non_positive_amount`);
    }
    if (i > 0) {
      if (entries[i].period <= entries[i - 1].period) {
        violations.push(`period_${entries[i].period}_not_strictly_increasing`);
      }
      if (entries[i].dueTimestampSec <= entries[i - 1].dueTimestampSec) {
        violations.push(`period_${entries[i].period}_timestamp_not_monotonic`);
      }
    }
  }
  return { valid: violations.length === 0, violations };
}

export interface OracleCircuitBreakerState {
  status: "closed" | "open" | "half_open";
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  trippedAtMs: number | null;
}

export function stepOracleCircuitBreakerDrill(
  state: OracleCircuitBreakerState,
  event: { ok: boolean; nowMs: number; callerAuthorized: boolean },
  failureThreshold = 3,
  recoverySuccessThreshold = 2,
  cooldownMs = 30_000,
): OracleCircuitBreakerState {
  if (!event.callerAuthorized) {
    throw new Error("ERR_UNAUTHORIZED_ORACLE_DRILL");
  }
  if (!event.ok) {
    const failures = state.consecutiveFailures + 1;
    if (state.status === "half_open" || failures >= failureThreshold) {
      return {
        status: "open",
        consecutiveFailures: failures,
        consecutiveSuccesses: 0,
        trippedAtMs: event.nowMs,
      };
    }
    return { ...state, consecutiveFailures: failures, consecutiveSuccesses: 0 };
  }

  if (state.status === "open") {
    if (state.trippedAtMs !== null && event.nowMs - state.trippedAtMs >= cooldownMs) {
      return {
        status: "half_open",
        consecutiveFailures: 0,
        consecutiveSuccesses: 1,
        trippedAtMs: state.trippedAtMs,
      };
    }
    return state;
  }

  if (state.status === "half_open") {
    const successes = state.consecutiveSuccesses + 1;
    if (successes >= recoverySuccessThreshold) {
      return {
        status: "closed",
        consecutiveFailures: 0,
        consecutiveSuccesses: successes,
        trippedAtMs: null,
      };
    }
    return { ...state, consecutiveSuccesses: successes };
  }

  return {
    status: "closed",
    consecutiveFailures: 0,
    consecutiveSuccesses: state.consecutiveSuccesses + 1,
    trippedAtMs: null,
  };
}
