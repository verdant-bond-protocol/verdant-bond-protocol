import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { QuoteConversionController } from './quote-conversion.controller';
import { QuoteConversionService } from './quote-conversion.service';
import {
  CURRENCY_RATE_SOURCE,
  CurrencyRateSource,
  QUOTE_CONVERSION_CONFIG,
} from './quote-conversion.interface';
import { buildControllerApp } from '../test/controller-guard.harness';
import { TestRole } from '../test/guard-role-mocks';
import { createGlobalValidationPipe } from '../common/pipes/global-validation.pipe';
import { I128_MAX, MAX_MINOR_UNITS_STRING_LENGTH } from '../common/utils/bigint.util';

/**
 * API contract tests for large-integer financial values on `POST /valuations/quotes`
 * (issue #774; see `docs/large-integer-financial-values.md`).
 *
 * Covers:
 *   - Normal: exact BigInt round-trip across IEEE-754 precision boundaries
 *     (1, MAX_SAFE_INTEGER, MAX_SAFE_INTEGER + 1/2, 10^18, zero-padded inputs)
 *     with floor-division invariant `convertedAmount * den + dust === amount * num`
 *     and quoted-string wire serialization.
 *   - Failure: JSON numbers (safe and unsafe), zero, signs, decimals, exponents,
 *     hex, `n` suffix, whitespace, non-ASCII digits, > i128 max, over-long strings,
 *     and wrong JSON types return 400 before reaching `QuoteConversionService`.
 *   - Retry: idempotent retries return identical quotes; conflicting payload on
 *     the same `Idempotency-Key` returns 409; a client rejected for sending a
 *     JSON number recovers cleanly by resending as a string with the same key.
 *   - Authorization: unauthenticated (`anon`) gets 401 before validation (even
 *     for malformed amounts); authorized roles succeed.
 */

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const DEFAULT_MAX_AMOUNT = 10n ** 18n;

const stubRateSource: CurrencyRateSource = {
  id: 'test-static',
  async getRate(baseCurrency: string, quoteCurrency: string) {
    return {
      baseCurrency,
      quoteCurrency,
      rateNumerator: '1085000',
      rateDenominator: '1000000',
      referenceRateNumerator: '1085000',
      referenceRateDenominator: '1000000',
      scale: 6,
      source: 'test-static',
      observedAt: new Date(),
    };
  },
};

describe('QuoteConversionController large-integer financial value contract (#774)', () => {
  let app: INestApplication;
  let issueQuoteSpy: jest.SpyInstance;

  beforeAll(async () => {
    app = await buildControllerApp(
      QuoteConversionController,
      [
        QuoteConversionService,
        { provide: CURRENCY_RATE_SOURCE, useValue: stubRateSource },
        {
          provide: QUOTE_CONVERSION_CONFIG,
          useValue: {
            ttlMs: 60_000,
            maxRateAgeMs: 60_000,
            maxSlippageBps: 100,
            maxAmountMinorUnits: DEFAULT_MAX_AMOUNT,
            maxRateValue: 10n ** 15n,
          },
        },
      ],
      (a) => a.useGlobalPipes(createGlobalValidationPipe()),
    );
    issueQuoteSpy = jest.spyOn(app.get(QuoteConversionService), 'issueQuote');
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => issueQuoteSpy.mockClear());

  const postRaw = (rawJson: string, role: TestRole = 'user', idempotencyKey?: string) => {
    const req = request(app.getHttpServer())
      .post('/valuations/quotes')
      .set('x-test-role', role)
      .set('content-type', 'application/json');
    if (idempotencyKey) {
      req.set('idempotency-key', idempotencyKey);
    }
    return req.send(rawJson);
  };

  const post = (body: Record<string, unknown>, role: TestRole = 'user', idempotencyKey?: string) =>
    postRaw(JSON.stringify(body), role, idempotencyKey);

  describe('normal path: exact round-trip across precision boundaries', () => {
    const boundaries: Array<[string, string, bigint]> = [
      ['one minor unit', '1', 1n],
      ['zero-padded canonicalization', '000012345', 12_345n],
      ['Number.MAX_SAFE_INTEGER', MAX_SAFE.toString(), MAX_SAFE],
      ['MAX_SAFE_INTEGER + 1', (MAX_SAFE + 1n).toString(), MAX_SAFE + 1n],
      ['MAX_SAFE_INTEGER + 2 (unrepresentable as IEEE-754 double)', (MAX_SAFE + 2n).toString(), MAX_SAFE + 2n],
      ['900 billion minor units (18 digits)', '900000000000000000', 900_000_000_000_000_000n],
    ];

    it.each(boundaries)(
      '%s converts with exact BigInt floor division and quoted-string wire output',
      async (_label, rawAmount, expectedAmount) => {
        const res = await post({
          baseCurrency: 'USDC',
          quoteCurrency: 'EURC',
          amount: rawAmount,
          purpose: 'bond_subscription',
        }).expect(201);

        const num = 1_085_000n;
        const den = 1_000_000n;
        const expectedConverted = (expectedAmount * num) / den;
        const expectedDust = (expectedAmount * num) % den;

        expect(res.body.amount).toBe(expectedAmount.toString());
        expect(res.body.convertedAmount).toBe(expectedConverted.toString());
        expect(res.body.dust).toBe(expectedDust.toString());

        // Financial invariant: floor division never creates money.
        expect(BigInt(res.body.convertedAmount) * den + BigInt(res.body.dust)).toBe(
          expectedAmount * num,
        );

        // Raw JSON wire check: amounts must be quoted strings, never bare numbers.
        expect(res.text).toContain(`"amount":"${expectedAmount.toString()}"`);
        expect(res.text).toContain(`"convertedAmount":"${expectedConverted.toString()}"`);
        expect(res.text).toContain(`"dust":"${expectedDust.toString()}"`);
      },
    );
  });

  describe('failure path: invalid, unsafe, or out-of-range amounts rejected with 400', () => {
    const rejectedRawBodies: Array<[string, string]> = [
      [
        'safe JSON number',
        '{"baseCurrency":"USDC","quoteCurrency":"EURC","amount":1000,"purpose":"bond_subscription"}',
      ],
      [
        'unsafe JSON number (> MAX_SAFE_INTEGER)',
        '{"baseCurrency":"USDC","quoteCurrency":"EURC","amount":12345678901234567891,"purpose":"bond_subscription"}',
      ],
      [
        'zero string',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '0', purpose: 'bond_subscription' }),
      ],
      [
        'zero-padded zero string',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '0000', purpose: 'bond_subscription' }),
      ],
      [
        'negative string',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '-100', purpose: 'bond_subscription' }),
      ],
      [
        'plus-signed string',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '+100', purpose: 'bond_subscription' }),
      ],
      [
        'decimal string',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '100.50', purpose: 'bond_subscription' }),
      ],
      [
        'scientific notation',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '1e18', purpose: 'bond_subscription' }),
      ],
      [
        'hex string',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '0xff', purpose: 'bond_subscription' }),
      ],
      [
        'BigInt literal suffix',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '100n', purpose: 'bond_subscription' }),
      ],
      [
        'underscore separator',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '1_000', purpose: 'bond_subscription' }),
      ],
      [
        'leading whitespace',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: ' 100', purpose: 'bond_subscription' }),
      ],
      [
        'trailing whitespace',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '100 ', purpose: 'bond_subscription' }),
      ],
      [
        'non-ASCII digits',
        JSON.stringify({ baseCurrency: 'USDC', quoteCurrency: 'EURC', amount: '١٢٣', purpose: 'bond_subscription' }),
      ],
      [
        'i128 max + 1',
        JSON.stringify({
          baseCurrency: 'USDC',
          quoteCurrency: 'EURC',
          amount: (I128_MAX + 1n).toString(),
          purpose: 'bond_subscription',
        }),
      ],
      [
        'over-long zero-padded string (> 64 chars)',
        JSON.stringify({
          baseCurrency: 'USDC',
          quoteCurrency: 'EURC',
          amount: '0'.repeat(MAX_MINOR_UNITS_STRING_LENGTH) + '1',
          purpose: 'bond_subscription',
        }),
      ],
      [
        '10,000-digit string',
        JSON.stringify({
          baseCurrency: 'USDC',
          quoteCurrency: 'EURC',
          amount: '9'.repeat(10_000),
          purpose: 'bond_subscription',
        }),
      ],
      [
        'boolean',
        '{"baseCurrency":"USDC","quoteCurrency":"EURC","amount":true,"purpose":"bond_subscription"}',
      ],
      [
        'null',
        '{"baseCurrency":"USDC","quoteCurrency":"EURC","amount":null,"purpose":"bond_subscription"}',
      ],
      [
        'object',
        '{"baseCurrency":"USDC","quoteCurrency":"EURC","amount":{"value":"100"},"purpose":"bond_subscription"}',
      ],
    ];

    it.each(rejectedRawBodies)('rejects %s with 400 before invoking service', async (_label, rawJson) => {
      const res = await postRaw(rawJson).expect(400);
      expect(issueQuoteSpy).not.toHaveBeenCalled();
      expect(JSON.stringify(res.body.message)).toContain(
        'amount must be a positive integer string in minor units',
      );
    });
  });

  describe('retry path: idempotent retries and recovery after validation failure', () => {
    it('returns the identical quote on retry with the same Idempotency-Key', async () => {
      const key = 'quote-retry-large-int-1';
      const payload = {
        baseCurrency: 'USDC',
        quoteCurrency: 'EURC',
        amount: (MAX_SAFE + 2n).toString(),
        purpose: 'bond_subscription',
      };

      const first = await post(payload, 'user', key).expect(201);
      const second = await post(payload, 'user', key).expect(201);

      expect(second.body).toEqual(first.body);
      expect(second.body.id).toBe(first.body.id);
    });

    it('rejects reusing an Idempotency-Key with a different large-integer amount (409)', async () => {
      const key = 'quote-retry-conflict-1';
      await post(
        {
          baseCurrency: 'USDC',
          quoteCurrency: 'EURC',
          amount: (MAX_SAFE + 1n).toString(),
          purpose: 'bond_subscription',
        },
        'user',
        key,
      ).expect(201);

      await post(
        {
          baseCurrency: 'USDC',
          quoteCurrency: 'EURC',
          amount: (MAX_SAFE + 2n).toString(),
          purpose: 'bond_subscription',
        },
        'user',
        key,
      ).expect(409);
    });

    it('recovers cleanly when a client retries as a string after a JSON-number 400', async () => {
      const key = 'quote-recover-after-400';
      await postRaw(
        '{"baseCurrency":"USDC","quoteCurrency":"EURC","amount":9007199254740993,"purpose":"bond_subscription"}',
        'user',
        key,
      ).expect(400);
      expect(issueQuoteSpy).not.toHaveBeenCalled();

      const recovered = await post(
        {
          baseCurrency: 'USDC',
          quoteCurrency: 'EURC',
          amount: '9007199254740993',
          purpose: 'bond_subscription',
        },
        'user',
        key,
      ).expect(201);

      expect(recovered.body.amount).toBe('9007199254740993');
    });
  });

  describe('authorization path: auth runs before amount validation', () => {
    it('returns 401 for unauthenticated caller even with a malformed JSON-number amount', async () => {
      await postRaw(
        '{"baseCurrency":"USDC","quoteCurrency":"EURC","amount":12345678901234567891,"purpose":"bond_subscription"}',
        'anon',
      ).expect(401);
      expect(issueQuoteSpy).not.toHaveBeenCalled();
    });

    it.each<TestRole>(['user', 'verified', 'provider', 'admin'])(
      'allows authorized role %s and returns exact BigInt conversion',
      async (role) => {
        const res = await post(
          {
            baseCurrency: 'USDC',
            quoteCurrency: 'EURC',
            amount: (MAX_SAFE + 2n).toString(),
            purpose: 'bond_subscription',
          },
          role,
        ).expect(201);
        expect(res.body.amount).toBe((MAX_SAFE + 2n).toString());
      },
    );
  });
});
