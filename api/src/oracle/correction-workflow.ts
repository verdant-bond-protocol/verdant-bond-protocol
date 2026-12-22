/**
 * Oracle data correction workflow core (#607).
 *
 * Builds on the historical correction endpoint (#461) and fixes what made it
 * unsafe for money:
 *
 *   - Deltas chain: a correction is measured against the report's *effective*
 *     value (the latest correction), not the original, so two corrections in a
 *     row no longer double-count the true-up.
 *   - True-ups go to explicit bond/period targets. #461 always posted the whole
 *     delta to bond 1, period 0. The delta is now split across targets by basis
 *     points using largest-remainder rounding, so the legs sum to the delta
 *     exactly (no credit created or destroyed by rounding).
 *   - Each target is a leg with its own state (PENDING / APPLIED / FAILED /
 *     CANCELLED). A failed leg is retried on its own; an applied leg is never
 *     resubmitted, so a retry cannot double-post.
 *   - A correction can be reversed with a compensating record that restores the
 *     previous effective value and posts negating legs for what was applied.
 *
 * Pure: no I/O, no clock.
 */

export const BPS_DENOMINATOR = 10_000;
export const MAX_TRUE_UP_TARGETS = 50;
export const MAX_LEG_ATTEMPTS = 5;

export interface TrueUpTarget {
  bondId: number;
  periodIndex: number;
  /** Share of the delta in basis points; all targets must sum to 10000. */
  shareBps: number;
}

export type TrueUpLegStatus = 'PENDING' | 'APPLIED' | 'FAILED' | 'CANCELLED';

export interface TrueUpLeg {
  legId: string;
  bondId: number;
  periodIndex: number;
  /** Signed i128 as a decimal string. */
  amount: string;
  status: TrueUpLegStatus;
  attempts: number;
  lastError?: string;
  transactionHash?: string;
  appliedAt?: string;
}

/**
 * COMPLETED        every leg applied, or no on-chain true-up was needed/requested
 * PENDING_TARGETS  a true-up is owed but no targets were given (attach on retry)
 * TRUE_UP_PENDING  at least one leg is PENDING or FAILED
 * REVERSED         superseded by a compensating REVERSAL record
 */
export type CorrectionStatus = 'COMPLETED' | 'PENDING_TARGETS' | 'TRUE_UP_PENDING' | 'REVERSED';

export class CorrectionWorkflowError extends Error {
  constructor(
    readonly code:
      | 'INVALID_TARGETS'
      | 'INVALID_AMOUNT'
      | 'NOT_REVERSIBLE'
      | 'NOT_RETRYABLE'
      | 'ATTEMPTS_EXHAUSTED',
    message: string,
  ) {
    super(message);
    this.name = 'CorrectionWorkflowError';
  }
}

/** Throws CorrectionWorkflowError('INVALID_TARGETS') unless targets are a valid split. */
export function validateTrueUpTargets(targets: TrueUpTarget[]): void {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new CorrectionWorkflowError('INVALID_TARGETS', 'at least one true-up target is required');
  }
  if (targets.length > MAX_TRUE_UP_TARGETS) {
    throw new CorrectionWorkflowError('INVALID_TARGETS', `at most ${MAX_TRUE_UP_TARGETS} true-up targets`);
  }
  const seen = new Set<string>();
  let total = 0;
  for (const t of targets) {
    if (!Number.isSafeInteger(t.bondId) || t.bondId <= 0) {
      throw new CorrectionWorkflowError('INVALID_TARGETS', 'bondId must be a positive integer');
    }
    if (!Number.isInteger(t.periodIndex) || t.periodIndex < 0 || t.periodIndex > 0xffffffff) {
      throw new CorrectionWorkflowError('INVALID_TARGETS', 'periodIndex must be a u32');
    }
    if (!Number.isInteger(t.shareBps) || t.shareBps <= 0 || t.shareBps > BPS_DENOMINATOR) {
      throw new CorrectionWorkflowError('INVALID_TARGETS', 'shareBps must be an integer in 1..10000');
    }
    const key = `${t.bondId}:${t.periodIndex}`;
    if (seen.has(key)) {
      throw new CorrectionWorkflowError('INVALID_TARGETS', `duplicate true-up target bond ${t.bondId} period ${t.periodIndex}`);
    }
    seen.add(key);
    total += t.shareBps;
  }
  if (total !== BPS_DENOMINATOR) {
    throw new CorrectionWorkflowError('INVALID_TARGETS', `true-up shares must sum to 10000 bps (got ${total})`);
  }
}

/**
 * Splits `delta` across targets. Largest-remainder (Hamilton) rounding on the
 * absolute value, ties broken by input order, then the sign is re-applied:
 * sum(amounts) === delta always, and |amount_i - delta*share_i| < 1.
 */
export function allocateTrueUp(delta: bigint, targets: TrueUpTarget[]): Array<TrueUpTarget & { amount: bigint }> {
  validateTrueUpTargets(targets);
  const sign = delta < 0n ? -1n : 1n;
  const abs = delta * sign;
  const denom = BigInt(BPS_DENOMINATOR);

  const rows = targets.map((t, i) => {
    const exact = abs * BigInt(t.shareBps);
    return { t, i, floor: exact / denom, remainder: exact % denom };
  });
  let leftover = abs - rows.reduce((sum, r) => sum + r.floor, 0n);
  const order = [...rows].sort((a, b) => (a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1));
  for (const r of order) {
    if (leftover === 0n) break;
    r.floor += 1n;
    leftover -= 1n;
  }
  return rows.map((r) => ({ ...r.t, amount: r.floor * sign }));
}

export function buildLegs(correctionId: string, delta: bigint, targets: TrueUpTarget[]): TrueUpLeg[] {
  return allocateTrueUp(delta, targets)
    .filter((a) => a.amount !== 0n)
    .map((a, idx) => ({
      legId: `${correctionId}:leg-${idx + 1}`,
      bondId: a.bondId,
      periodIndex: a.periodIndex,
      amount: a.amount.toString(),
      status: 'PENDING' as const,
      attempts: 0,
    }));
}

/** Status of a non-reversed record from its legs. */
export function deriveStatus(opts: { compensate: boolean; delta: bigint; legs: TrueUpLeg[] }): CorrectionStatus {
  if (!opts.compensate || opts.delta === 0n) return 'COMPLETED';
  if (opts.legs.length === 0) return 'PENDING_TARGETS';
  const live = opts.legs.filter((l) => l.status !== 'CANCELLED');
  return live.every((l) => l.status === 'APPLIED') ? 'COMPLETED' : 'TRUE_UP_PENDING';
}

/** Legs a retry should (re)submit. APPLIED and CANCELLED legs are never retried. */
export function retryableLegs(legs: TrueUpLeg[]): TrueUpLeg[] {
  return legs.filter((l) => l.status === 'PENDING' || l.status === 'FAILED');
}

/** Negating legs for everything that actually reached the chain. */
export function buildReversalLegs(reversalId: string, original: TrueUpLeg[]): TrueUpLeg[] {
  return original
    .filter((l) => l.status === 'APPLIED')
    .map((l, idx) => ({
      legId: `${reversalId}:leg-${idx + 1}`,
      bondId: l.bondId,
      periodIndex: l.periodIndex,
      amount: (-BigInt(l.amount)).toString(),
      status: 'PENDING' as const,
      attempts: 0,
    }));
}

export interface ChainRecord {
  correctionId: string;
  kind?: 'CORRECTION' | 'REVERSAL';
  originalCarbonSequestered: string;
  correctedCarbonSequestered: string;
  carbonDelta: string;
  status?: CorrectionStatus;
  legs?: TrueUpLeg[];
  compensateBonds?: boolean;
}

export interface CorrectionInvariantResult {
  ok: boolean;
  violations: string[];
  effectiveCarbon: string;
  /** Sum of APPLIED legs across the chain: what the chain has actually been told. */
  appliedTrueUp: string;
  /** Sum of non-cancelled legs: what it will have been told once retries finish. */
  scheduledTrueUp: string;
}

/**
 * Financial invariants over a report's correction chain:
 *   1. continuity   record[i].original == record[i-1].corrected (record[0] vs report)
 *   2. delta        corrected - original == carbonDelta for every record
 *   3. legs         non-cancelled legs sum to carbonDelta whenever a record has legs
 */
export function checkCorrectionChain(reportCarbon: string, chain: ChainRecord[]): CorrectionInvariantResult {
  const violations: string[] = [];
  let expectedOriginal = BigInt(reportCarbon);
  let applied = 0n;
  let scheduled = 0n;
  for (const r of chain) {
    const original = BigInt(r.originalCarbonSequestered);
    const corrected = BigInt(r.correctedCarbonSequestered);
    if (original !== expectedOriginal) {
      violations.push(`${r.correctionId}: starts from ${original} but the effective value was ${expectedOriginal}`);
    }
    if (corrected - original !== BigInt(r.carbonDelta)) {
      violations.push(`${r.correctionId}: carbonDelta ${r.carbonDelta} != ${corrected - original}`);
    }
    const legs = (r.legs ?? []).filter((l) => l.status !== 'CANCELLED');
    const legSum = legs.reduce((s, l) => s + BigInt(l.amount), 0n);
    if (r.kind !== 'REVERSAL' && r.status !== 'REVERSED' && legs.length > 0 && legSum !== BigInt(r.carbonDelta)) {
      violations.push(`${r.correctionId}: true-up legs sum to ${legSum}, expected ${r.carbonDelta}`);
    }
    applied += legs.filter((l) => l.status === 'APPLIED').reduce((s, l) => s + BigInt(l.amount), 0n);
    scheduled += legSum;
    expectedOriginal = corrected;
  }
  return {
    ok: violations.length === 0,
    violations,
    effectiveCarbon: expectedOriginal.toString(),
    appliedTrueUp: applied.toString(),
    scheduledTrueUp: scheduled.toString(),
  };
}
