# Governance, Retention, Coupon Validation & Oracle Recovery

- **Compliance Evidence Retention**: `evaluateComplianceRetention()` prevents deletion of immutable or in-window compliance evidence records.
- **Release Readiness Gate**: `evaluateReleaseReadinessGate()` requires contract builds, API review, tests, security sign-off, and rollback verification before release.
- **Coupon Schedule Monotonicity**: `validateCouponScheduleMonotonicity()` enforces strictly increasing period indices, monotonic timestamps, and positive coupon amounts.
- **Oracle Circuit-Breaker Recovery Drill**: `stepOracleCircuitBreakerDrill()` exercises `closed -> open -> half_open -> closed` transitions with authorization checks and cooldown enforcement.
