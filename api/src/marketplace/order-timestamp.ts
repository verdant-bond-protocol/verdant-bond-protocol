import { BadRequestException } from '@nestjs/common';

/**
 * Signed marketplace order timestamp validation (#772).
 *
 * A signed order carries `signedAt` and `expiresAt` as Unix epoch milliseconds
 * chosen by the signer. Before an order is accepted we reject timestamps that
 * are in the future beyond allowed clock skew, too old, expired, or whose
 * lifetime is outside the permitted window. Validation is pure: callers pass
 * `nowMs` so behaviour is deterministic under test.
 */
export const ORDER_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const ORDER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const ORDER_MAX_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;

export interface OrderTimestampPolicy {
  maxClockSkewMs: number;
  maxAgeMs: number;
  maxLifetimeMs: number;
}

export const DEFAULT_ORDER_TIMESTAMP_POLICY: OrderTimestampPolicy = {
  maxClockSkewMs: ORDER_MAX_CLOCK_SKEW_MS,
  maxAgeMs: ORDER_MAX_AGE_MS,
  maxLifetimeMs: ORDER_MAX_LIFETIME_MS,
};

export interface SignedOrderTimestamps {
  signedAt: number;
  expiresAt: number;
}

export type OrderTimestampErrorCode =
  | 'ORDER_SIGNED_AT_INVALID'
  | 'ORDER_SIGNED_IN_FUTURE'
  | 'ORDER_SIGNATURE_STALE'
  | 'ORDER_EXPIRES_BEFORE_SIGNED'
  | 'ORDER_EXPIRED'
  | 'ORDER_LIFETIME_EXCEEDED';

/**
 * Returns the first violated rule, or `null` when the timestamps are valid.
 * Exposed separately from the throwing variant so callers can map codes.
 */
export function findOrderTimestampViolation(
  ts: SignedOrderTimestamps,
  nowMs: number,
  policy: OrderTimestampPolicy = DEFAULT_ORDER_TIMESTAMP_POLICY,
): { code: OrderTimestampErrorCode; message: string } | null {
  if (!Number.isSafeInteger(ts.signedAt) || ts.signedAt <= 0) {
    return { code: 'ORDER_SIGNED_AT_INVALID', message: 'signedAt must be a positive integer (ms)' };
  }
  if (!Number.isSafeInteger(ts.expiresAt) || ts.expiresAt <= 0) {
    return { code: 'ORDER_SIGNED_AT_INVALID', message: 'expiresAt must be a positive integer (ms)' };
  }
  if (ts.signedAt > nowMs + policy.maxClockSkewMs) {
    return { code: 'ORDER_SIGNED_IN_FUTURE', message: 'signedAt is ahead of server time beyond allowed clock skew' };
  }
  if (nowMs - ts.signedAt > policy.maxAgeMs) {
    return { code: 'ORDER_SIGNATURE_STALE', message: 'order signature is older than the maximum allowed age' };
  }
  if (ts.expiresAt <= ts.signedAt) {
    return { code: 'ORDER_EXPIRES_BEFORE_SIGNED', message: 'expiresAt must be after signedAt' };
  }
  if (ts.expiresAt <= nowMs) {
    return { code: 'ORDER_EXPIRED', message: 'order has expired' };
  }
  if (ts.expiresAt - ts.signedAt > policy.maxLifetimeMs) {
    return { code: 'ORDER_LIFETIME_EXCEEDED', message: 'order lifetime exceeds the maximum allowed window' };
  }
  return null;
}

/** Throws `BadRequestException` with a stable code when the order is invalid. */
export function assertOrderTimestamps(
  ts: SignedOrderTimestamps,
  nowMs: number,
  policy: OrderTimestampPolicy = DEFAULT_ORDER_TIMESTAMP_POLICY,
): void {
  const violation = findOrderTimestampViolation(ts, nowMs, policy);
  if (violation) {
    throw new BadRequestException({
      code: violation.code,
      message: violation.message,
    });
  }
}
