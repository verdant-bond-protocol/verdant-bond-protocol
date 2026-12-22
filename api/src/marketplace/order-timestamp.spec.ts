import { BadRequestException } from '@nestjs/common';
import {
  assertOrderTimestamps,
  findOrderTimestampViolation,
  ORDER_MAX_LIFETIME_MS,
} from './order-timestamp';

const NOW = 1_800_000_000_000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

describe('order timestamp validation (#772)', () => {
  it('accepts a freshly signed order with a sane lifetime', () => {
    expect(findOrderTimestampViolation({ signedAt: NOW - MINUTE, expiresAt: NOW + HOUR }, NOW)).toBeNull();
  });

  it('accepts signedAt slightly ahead of server time within clock skew', () => {
    expect(findOrderTimestampViolation({ signedAt: NOW + MINUTE, expiresAt: NOW + HOUR }, NOW)).toBeNull();
  });

  it('rejects signedAt beyond allowed clock skew in the future', () => {
    expect(findOrderTimestampViolation({ signedAt: NOW + 10 * MINUTE, expiresAt: NOW + HOUR }, NOW)?.code).toBe(
      'ORDER_SIGNED_IN_FUTURE',
    );
  });

  it('rejects a stale signature', () => {
    expect(findOrderTimestampViolation({ signedAt: NOW - 25 * HOUR, expiresAt: NOW + HOUR }, NOW)?.code).toBe(
      'ORDER_SIGNATURE_STALE',
    );
  });

  it('rejects expiresAt not after signedAt', () => {
    expect(findOrderTimestampViolation({ signedAt: NOW, expiresAt: NOW }, NOW)?.code).toBe(
      'ORDER_EXPIRES_BEFORE_SIGNED',
    );
  });

  it('rejects an already expired order', () => {
    expect(findOrderTimestampViolation({ signedAt: NOW - 2 * HOUR, expiresAt: NOW - HOUR }, NOW)?.code).toBe(
      'ORDER_EXPIRED',
    );
    expect(findOrderTimestampViolation({ signedAt: NOW - MINUTE, expiresAt: NOW - 1 }, NOW)?.code).toBe(
      'ORDER_EXPIRED',
    );
  });

  it('rejects lifetimes beyond the maximum window', () => {
    expect(
      findOrderTimestampViolation({ signedAt: NOW, expiresAt: NOW + ORDER_MAX_LIFETIME_MS + 1 }, NOW)?.code,
    ).toBe('ORDER_LIFETIME_EXCEEDED');
  });

  it('rejects non-integer or non-positive timestamps', () => {
    expect(findOrderTimestampViolation({ signedAt: 1.5, expiresAt: NOW + HOUR }, NOW)?.code).toBe(
      'ORDER_SIGNED_AT_INVALID',
    );
    expect(findOrderTimestampViolation({ signedAt: 0, expiresAt: NOW + HOUR }, NOW)?.code).toBe(
      'ORDER_SIGNED_AT_INVALID',
    );
  });

  it('assertOrderTimestamps throws BadRequestException with the stable code', () => {
    expect(() => assertOrderTimestamps({ signedAt: NOW - MINUTE, expiresAt: NOW - 1 }, NOW)).toThrow(
      BadRequestException,
    );
    try {
      assertOrderTimestamps({ signedAt: NOW - MINUTE, expiresAt: NOW - 1 }, NOW);
    } catch (err: any) {
      expect(err.getResponse().code).toBe('ORDER_EXPIRED');
    }
  });

  it('does not throw for valid timestamps', () => {
    expect(() => assertOrderTimestamps({ signedAt: NOW - MINUTE, expiresAt: NOW + HOUR }, NOW)).not.toThrow();
  });
});
