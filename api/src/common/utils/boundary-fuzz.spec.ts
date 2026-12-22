/**
 * Boundary and malformed-payload coverage (#420).
 *
 * These tests exercise numeric boundaries, type coercions, and malformed
 * inputs across the shared utilities.  They are not property-based fuzz in
 * the libFuzzer sense, but they cover the same classes of inputs that fuzz
 * engines typically discover first: extremes of numeric range, NaN/Infinity,
 * empty/null/undefined, wrong types, and oversized strings.
 */

import { BadRequestException, ConflictException, ForbiddenException } from '@nestjs/common';
import { StrKey } from '@stellar/stellar-sdk';
import {
  I128_MAX,
  MAX_MINOR_UNITS_STRING_LENGTH,
  parseMinorUnits,
  toSafeNumber,
  toBigIntString,
  toFlexibleNumber,
} from './bigint.util';
import { sortRecords, BOND_STATUS_PRIORITY } from './sort-records.util';
import { checkInputLimits, assertInputLimits } from '../validation/input-limits';
import { BoundedCacheService } from '../services/bounded-cache.service';
import { FeatureFlag, FeatureFlagsService } from '../../config/feature-flags.service';
import { RiskScoringService } from '../services/risk-scoring.service';
import { seededRandom } from '../../test/chaos.harness';

// ── toSafeNumber ─────────────────────────────────────────────────────────────

describe('toSafeNumber — boundary inputs', () => {
  it('accepts Number.MAX_SAFE_INTEGER exactly', () => {
    expect(toSafeNumber(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('accepts Number.MIN_SAFE_INTEGER exactly', () => {
    expect(toSafeNumber(Number.MIN_SAFE_INTEGER)).toBe(Number.MIN_SAFE_INTEGER);
  });

  it('accepts 0', () => {
    expect(toSafeNumber(0)).toBe(0);
  });

  it('throws for BigInt exceeding MAX_SAFE_INTEGER', () => {
    expect(() => toSafeNumber(BigInt(Number.MAX_SAFE_INTEGER) + 1n)).toThrow(RangeError);
  });

  it('throws for BigInt below MIN_SAFE_INTEGER', () => {
    expect(() => toSafeNumber(BigInt(Number.MIN_SAFE_INTEGER) - 1n)).toThrow(RangeError);
  });

  it('throws for NaN coercion (NaN is not safe integer)', () => {
    // Number(NaN) is not a safe integer
    expect(() => toSafeNumber(NaN as unknown as number)).toThrow(RangeError);
  });

  it('throws for Infinity', () => {
    expect(() => toSafeNumber(Infinity as unknown as number)).toThrow(RangeError);
  });

  it('throws for -Infinity', () => {
    expect(() => toSafeNumber(-Infinity as unknown as number)).toThrow(RangeError);
  });
});

// ── toBigIntString ────────────────────────────────────────────────────────────

describe('toBigIntString — boundary inputs', () => {
  it('serialises MAX_SAFE_INTEGER without loss', () => {
    expect(toBigIntString(Number.MAX_SAFE_INTEGER)).toBe('9007199254740991');
  });

  it('serialises zero', () => {
    expect(toBigIntString(0)).toBe('0');
  });

  it('serialises negative values', () => {
    expect(toBigIntString(-1)).toBe('-1');
  });

  it('serialises BigInt values larger than MAX_SAFE_INTEGER', () => {
    const large = 9007199254740992n; // MAX_SAFE_INTEGER + 1
    expect(toBigIntString(large)).toBe('9007199254740992');
  });
});

// ── toFlexibleNumber ──────────────────────────────────────────────────────────

describe('toFlexibleNumber — boundary inputs', () => {
  it('returns number for small values', () => {
    expect(typeof toFlexibleNumber(42n)).toBe('number');
  });

  it('returns string for values exceeding MAX_SAFE_INTEGER', () => {
    const oversized = BigInt(Number.MAX_SAFE_INTEGER) + 1n;
    expect(typeof toFlexibleNumber(oversized)).toBe('string');
  });

  it('returns string representation matching BigInt.toString()', () => {
    const oversized = 9007199254740993n;
    expect(toFlexibleNumber(oversized)).toBe('9007199254740993');
  });

  it('round-trips 0', () => {
    expect(toFlexibleNumber(0n)).toBe(0);
  });
});

// ── sortRecords — malformed / boundary inputs ─────────────────────────────────

describe('sortRecords — malformed payload coverage', () => {
  it('handles records with identical timestamps and ids without throwing', () => {
    const r = { id: 'a', status: 'Active', createdAt: '2024-01-01T00:00:00Z' };
    expect(() => sortRecords([r, { ...r }], BOND_STATUS_PRIORITY)).not.toThrow();
  });

  it('handles ISO string with timezone offset', () => {
    const input = [
      { id: 'b', status: 'Active', createdAt: '2024-06-01T12:00:00+05:30' },
      { id: 'a', status: 'Active', createdAt: '2024-06-01T00:00:00Z' },
    ];
    // +05:30 is 06:30 UTC — so 'a' (00:00 UTC) is earlier
    const result = sortRecords(input, BOND_STATUS_PRIORITY);
    expect(result[0].id).toBe('a');
  });

  it('handles a single-element array', () => {
    const input = [{ id: 'only', status: 'Active', createdAt: '2024-01-01' }];
    expect(sortRecords(input, BOND_STATUS_PRIORITY)).toHaveLength(1);
  });

  it('handles an empty status priority map — all records treated as equal priority', () => {
    const input = [
      { id: 'b', status: 'Matured', createdAt: '2024-01-02' },
      { id: 'a', status: 'Active', createdAt: '2024-01-01' },
    ];
    // No priority entry → both Infinity → sort falls through to createdAt
    const result = sortRecords(input, {});
    expect(result[0].createdAt).toBe('2024-01-01');
  });

  it('large batch (1 000 records) returns stable order without throwing', () => {
    const batch = Array.from({ length: 1000 }, (_, i) => ({
      id: `bond-${String(i).padStart(4, '0')}`,
      status: i % 2 === 0 ? 'Active' : 'Matured',
      createdAt: new Date(Date.UTC(2024, 0, 1) + i * 60_000).toISOString(),
    }));
    const sorted = sortRecords(batch, BOND_STATUS_PRIORITY);
    expect(sorted).toHaveLength(1000);
    // All Active records come before Matured records
    const firstMaturedIdx = sorted.findIndex((r) => r.status === 'Matured');
    let lastActiveIdx = -1;
    for (let i = sorted.length - 1; i >= 0; i--) {
      if (sorted[i].status === 'Active') {
        lastActiveIdx = i;
        break;
      }
    }
    if (firstMaturedIdx !== -1 && lastActiveIdx !== -1) {
      expect(lastActiveIdx).toBeLessThan(firstMaturedIdx);
    }
  });
});

// ── Deterministic Seeded Malformed Boundary Fuzz Suite (#728) ─────────────────

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const NON_BASE32_CHARS = '0189abcdefghijklmnopqrstuvwxyz!@#$%^&*()_+-=[]{}|;:\'",.<>?/`~ \t\r\n\0';

function randomBytes(rnd: () => number, length: number): Buffer {
  const buf = Buffer.alloc(length);
  for (let i = 0; i < length; i++) {
    buf[i] = Math.floor(rnd() * 256);
  }
  return buf;
}

function mutateSingleChar(str: string, rnd: () => number): string {
  const idx = Math.floor(rnd() * str.length);
  const original = str[idx];
  let replacement = BASE32_ALPHABET[Math.floor(rnd() * BASE32_ALPHABET.length)];
  if (replacement === original) {
    replacement = BASE32_ALPHABET[(BASE32_ALPHABET.indexOf(original) + 1) % BASE32_ALPHABET.length];
  }
  return str.slice(0, idx) + replacement + str.slice(idx + 1);
}

describe('Malformed boundary fuzzing — Stellar SEP-23 StrKeys (#728, seed=0x57E11A)', () => {
  const ITERATIONS = 200;

  it('accepts valid G, C, and M StrKeys and rejects single-char checksum mutations (normal + failure paths)', () => {
    const rnd = seededRandom(0x57E11A);

    for (let i = 0; i < ITERATIONS; i++) {
      const validG = StrKey.encodeEd25519PublicKey(randomBytes(rnd, 32));
      const validC = StrKey.encodeContract(randomBytes(rnd, 32));
      const validM = StrKey.encodeMed25519PublicKey(randomBytes(rnd, 40));

      expect(StrKey.isValidEd25519PublicKey(validG)).toBe(true);
      expect(StrKey.isValidContract(validC)).toBe(true);
      expect(StrKey.isValidMed25519PublicKey(validM)).toBe(true);

      // Cross-type rejection: C-contract is never a valid G-account, and vice versa
      expect(StrKey.isValidEd25519PublicKey(validC)).toBe(false);
      expect(StrKey.isValidContract(validG)).toBe(false);
      expect(StrKey.isValidEd25519PublicKey(validM)).toBe(false);

      // Single-character CRC16 checksum corruption must always fail cleanly without throwing
      expect(StrKey.isValidEd25519PublicKey(mutateSingleChar(validG, rnd))).toBe(false);
      expect(StrKey.isValidContract(mutateSingleChar(validC, rnd))).toBe(false);
      expect(StrKey.isValidMed25519PublicKey(mutateSingleChar(validM, rnd))).toBe(false);
    }
  });

  it('never throws and always rejects malformed, truncated, overlong, and non-string StrKey fuzz inputs', () => {
    const rnd = seededRandom(0xBAD57E);
    const nonStringPayloads: unknown[] = [
      null,
      undefined,
      0,
      Number.NaN,
      Infinity,
      true,
      false,
      {},
      [],
      ['G' + 'A'.repeat(55)],
      { toString: () => { throw new Error('trap'); } },
    ];

    for (const payload of nonStringPayloads) {
      expect(() => StrKey.isValidEd25519PublicKey(payload as string)).not.toThrow();
      expect(StrKey.isValidEd25519PublicKey(payload as string)).toBe(false);
      expect(() => StrKey.isValidContract(payload as string)).not.toThrow();
      expect(StrKey.isValidContract(payload as string)).toBe(false);
    }

    const prefixes = ['G', 'C', 'M', 'S', 'T', 'X', 'W', ''];
    for (let i = 0; i < ITERATIONS; i++) {
      const prefix = prefixes[Math.floor(rnd() * prefixes.length)];
      const len = Math.floor(rnd() * 120);
      let s = prefix;
      for (let j = 0; j < len; j++) {
        const useBadAlphabet = rnd() < 0.4;
        const pool = useBadAlphabet ? NON_BASE32_CHARS : BASE32_ALPHABET;
        s += pool[Math.floor(rnd() * pool.length)];
      }
      // Random strings should never crash validation
      expect(typeof StrKey.isValidEd25519PublicKey(s)).toBe('boolean');
      expect(typeof StrKey.isValidContract(s)).toBe('boolean');
      expect(typeof StrKey.isValidMed25519PublicKey(s)).toBe('boolean');
    }
  });
});

describe('Malformed boundary fuzzing — Soroban i128 minor units (#728, seed=0x128F02)', () => {
  const ITERATIONS = 200;

  it('rejects every malformed, overflowing, or non-canonical wire minor-unit input without throwing', () => {
    const rnd = seededRandom(0x128F02);

    const adversarialLiterals: unknown[] = [
      '',
      ' ',
      '-0',
      '-1',
      '+1',
      '1.0',
      '1e18',
      '0x10',
      '0o77',
      '0b101',
      '1_000',
      '100\0',
      '100\n',
      '١٢٣', // Arabic-Indic digits
      '１２３', // Fullwidth digits
      '9'.repeat(MAX_MINOR_UNITS_STRING_LENGTH + 1),
      (I128_MAX + 1n).toString(),
      (I128_MAX * 2n).toString(),
      null,
      undefined,
      100,
      Number.MAX_SAFE_INTEGER,
      Number.NaN,
      Infinity,
      100n,
      {},
      ['100'],
    ];

    for (const bad of adversarialLiterals) {
      expect(parseMinorUnits(bad)).toBeNull();
    }

    // Exact Soroban i128 boundaries: 0 and I128_MAX succeed, I128_MAX+1 fails
    expect(parseMinorUnits('0')).toBe(0n);
    expect(parseMinorUnits(I128_MAX.toString())).toBe(I128_MAX);
    expect(parseMinorUnits((I128_MAX + 1n).toString())).toBeNull();

    // Seeded fuzz over arbitrary ASCII/Unicode/overflow strings
    for (let i = 0; i < ITERATIONS; i++) {
      const length = 1 + Math.floor(rnd() * 80);
      let candidate = '';
      for (let j = 0; j < length; j++) {
        candidate += NON_BASE32_CHARS[Math.floor(rnd() * NON_BASE32_CHARS.length)];
      }
      const parsed = parseMinorUnits(candidate);
      if (parsed !== null) {
        expect(parsed >= 0n && parsed <= I128_MAX).toBe(true);
        expect(candidate.length).toBeLessThanOrEqual(MAX_MINOR_UNITS_STRING_LENGTH);
      }
    }
  });
});

describe('Malformed boundary fuzzing — structural limits & prototype safety (#728, seed=0x570C7)', () => {
  it('enforces iterative depth, key-width, array-length, string-length, and circular payload bounds without stack overflow', () => {
    // Deep nesting beyond maxDepth must return too_deep without overflowing the JS call stack
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 60; i++) {
      deep = { next: deep };
    }
    expect(checkInputLimits(deep, { maxDepth: 12 })).toEqual(
      expect.objectContaining({ code: 'too_deep' }),
    );
    expect(() => assertInputLimits(deep, { maxDepth: 12 })).toThrow(BadRequestException);

    // Circular reference must fail deterministically as unserializable
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(checkInputLimits(cyclic)).toEqual(
      expect.objectContaining({ code: 'unserializable' }),
    );

    // Oversized object key count
    const wide: Record<string, number> = {};
    for (let i = 0; i < 55; i++) wide[`k${i}`] = i;
    expect(checkInputLimits(wide, { maxObjectKeys: 50 })).toEqual(
      expect.objectContaining({ code: 'too_many_keys' }),
    );

    // Oversized array
    expect(checkInputLimits(new Array(21).fill(0), { maxArrayLength: 20 })).toEqual(
      expect.objectContaining({ code: 'array_too_long' }),
    );

    // Prototype pollution JSON payload remains safely bounded without mutating Object.prototype
    const parsed = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"status":"Active"}');
    expect(checkInputLimits(parsed)).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('keeps sortRecords total-ordered and safe under prototype-colliding statuses and malformed timestamps', () => {
    const rnd = seededRandom(0x570C7);
    const hostileStatuses = ['Active', 'Matured', '__proto__', 'constructor', 'toString', 'valueOf', '', 'Unknown'];
    const hostileTimestamps = [
      '2026-01-01T00:00:00Z',
      'not-a-date',
      '',
      'NaN',
      '999999999999999',
      '1970-01-01T00:00:00.000Z',
    ];

    const records = Array.from({ length: 120 }, (_, i) => ({
      id: `rec-${i}`,
      status: hostileStatuses[Math.floor(rnd() * hostileStatuses.length)],
      createdAt: hostileTimestamps[Math.floor(rnd() * hostileTimestamps.length)],
    }));

    const firstPass = sortRecords(records, BOND_STATUS_PRIORITY);
    const secondPass = sortRecords(records, BOND_STATUS_PRIORITY);

    expect(firstPass).toHaveLength(records.length);
    // Deterministic idempotent output across retries
    expect(firstPass.map((r) => r.id)).toEqual(secondPass.map((r) => r.id));

    // Known-priority statuses always precede prototype/unknown statuses
    const activeIndices = firstPass.map((r, idx) => (r.status === 'Active' ? idx : -1)).filter((i) => i >= 0);
    const protoIndices = firstPass.map((r, idx) => (r.status === 'toString' ? idx : -1)).filter((i) => i >= 0);
    if (activeIndices.length > 0 && protoIndices.length > 0) {
      expect(Math.max(...activeIndices)).toBeLessThan(Math.min(...protoIndices));
    }
  });
});

describe('Malformed boundary fuzzing — authorization & retry fail-closed invariants (#728, seed=0xA074F)', () => {
  it('fails closed for all malformed actor payloads across cache, rollout, and risk boundaries', async () => {
    const cache = new BoundedCacheService<number>(16, 60_000);
    cache.set('bond:1', 42);
    const flags = new FeatureFlagsService();
    const risk = new RiskScoringService();
    risk.scoreAction('transfer_large', 'victim-user', {});

    const malformedActors: any[] = [
      undefined,
      null,
      {},
      { id: '' },
      { id: '   ' },
      { id: 123, role: 'maintainer' },
      { id: 'u1', role: '__proto__' },
      { id: 'u1', role: 'maintainer\r\n' },
      { id: 'u1', role: 'admin_fake' },
      { id: 'u1', role: 'investor', permissions: ['*', 'toString'] },
      { id: 'u1', role: null, permissions: 'reconcile_cache' },
      { id: 'a'.repeat(5000), role: 'guest' },
    ];

    for (const badActor of malformedActors) {
      await expect(
        cache.invalidateBounded({ mode: 'keys', keys: ['bond:1'] }, badActor),
      ).rejects.toThrow(ForbiddenException);

      expect(() =>
        flags.transitionFeature(
          { flag: FeatureFlag.ENABLE_SECONDARY_MARKET, action: 'enable', reason: 'fuzz' },
          badActor,
        ),
      ).toThrow(ForbiddenException);

      expect(() => risk.getAuthorizedUserRiskHistory('victim-user', badActor)).toThrow(
        ForbiddenException,
      );
      expect(() =>
        risk.updatePolicy({ thresholds: { medium: 20, high: 40, critical: 60 } }, badActor),
      ).toThrow(ForbiddenException);
    }

    // Zero state mutation occurred across all rejected attempts
    expect(cache.get('bond:1')).toBe(42);
    expect(flags.isEnabled(FeatureFlag.ENABLE_SECONDARY_MARKET)).toBe(false);
    expect(risk.getActivePolicy().version).toBe(1);
  });

  it('maintains idempotent determinism under repeated malformed and valid retries', async () => {
    const rnd = seededRandom(0xA074F);
    const cache = new BoundedCacheService<number>(32, 60_000);
    const admin = { id: 'admin-fuzz', role: 'maintainer' };

    for (let i = 0; i < 20; i++) {
      cache.set(`k:${i}`, i);
    }

    // Valid idempotent retry produces identical output without re-evicting
    const op1 = await cache.invalidateBounded(
      { mode: 'prefix', prefix: 'k:1', maxBatchSize: 5, operationId: 'fuzz-retry-1' },
      admin,
    );
    const op1Retry = await cache.invalidateBounded(
      { mode: 'prefix', prefix: 'k:1', maxBatchSize: 5, operationId: 'fuzz-retry-1' },
      admin,
    );
    expect(op1Retry.replayed).toBe(true);
    expect(op1Retry.invalidatedKeys).toEqual(op1.invalidatedKeys);

    // Parameter drift on same operationId consistently throws ConflictException on every retry
    for (let attempt = 0; attempt < 5; attempt++) {
      await expect(
        cache.invalidateBounded(
          { mode: 'prefix', prefix: `k:${Math.floor(rnd() * 9) + 2}`, maxBatchSize: 5, operationId: 'fuzz-retry-1' },
          admin,
        ),
      ).rejects.toThrow(ConflictException);
    }
  });
});
