import { ForbiddenException } from '@nestjs/common';
import { lastValueFrom, of, throwError } from 'rxjs';
import {
  redactLogObject,
  redactLogValue,
  RequestLoggingInterceptor,
} from '../interceptors/request-logging.interceptor';
import { ExportStreamPipeline } from '../../exports/services/export-stream.pipeline';
import { createRedactionManifest } from '../../exports/services/export-field-redaction';
import { ExportRole, ExportableRecord } from '../../exports/interfaces/export.interface';

/**
 * Privacy redaction for logs and exports (#658): what must never leave the
 * process, across the normal, failure, retry and authorization paths.
 */

const SEED = 'SBKGCMBY56MHTT4EGE3YJIYL4CPWKSGJ7VDEQF4J3B3VO7M6DYXTEUC2';
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJHQUJDIn0.c2lnbmF0dXJl';
const ADDRESS = 'GABCDEFGHIJKLMNOPQRSTUVWXYZ234567ABCDEFGHIJKLMNOPQRSTUVWXYZ';

function captureLogs(interceptor: RequestLoggingInterceptor) {
  const lines: string[] = [];
  const logger = (interceptor as any).logger;
  jest.spyOn(logger, 'log').mockImplementation((m: unknown) => { lines.push(String(m)); });
  jest.spyOn(logger, 'error').mockImplementation((m: unknown) => { lines.push(String(m)); });
  return lines;
}

function httpContext(req: Record<string, unknown>) {
  const res = { setHeader: jest.fn() };
  return {
    switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }),
  } as any;
}

afterEach(() => jest.restoreAllMocks());

describe('log redaction (#658)', () => {
  describe('normal path', () => {
    it('never logs cookies, API keys, seeds, mnemonics or session ids by key', () => {
      const out = redactLogObject({
        cookie: 'sid=abc',
        'set-cookie': 'sid=abc',
        'x-api-key': 'live_123',
        apiKey: 'live_123',
        api_key: 'live_123',
        recoverySeed: SEED,
        mnemonic: 'abandon abandon abandon',
        sessionId: 's-1',
        credentials: { user: 'u', pass: 'p' },
      });
      for (const value of Object.values(out)) expect(value).toBe('[REDACTED]');
    });

    it('finds secrets inside free text under a harmless key', () => {
      const out = redactLogValue({
        note: `rotated ${SEED} today`,
        header: `Bearer ${JWT}`,
        raw: JWT,
        memo: `send to ${ADDRESS}`,
      }) as Record<string, string>;
      expect(JSON.stringify(out)).not.toContain(SEED);
      expect(JSON.stringify(out)).not.toContain(JWT);
      expect(out.header).toBe('Bearer [REDACTED]');
      expect(out.memo).toBe('send to GABCDE...WXYZ');
    });

    it('leaves non-secret values, numbers and public contract ids alone', () => {
      expect(redactLogValue({ bondId: 42, status: 'active', contract: 'CABC123' })).toEqual({
        bondId: 42,
        status: 'active',
        contract: 'CABC123',
      });
    });

    it('a request log line carries no header, body or query secret', async () => {
      const interceptor = new RequestLoggingInterceptor();
      const lines = captureLogs(interceptor);
      const req = {
        method: 'POST',
        url: `/bonds?token=${JWT}`,
        headers: { authorization: `Bearer ${JWT}`, cookie: 'sid=abc', 'x-api-key': 'live_123' },
        body: { investor: ADDRESS, seed: SEED, notes: `my seed is ${SEED}` },
      };
      await lastValueFrom(interceptor.intercept(httpContext(req), { handle: () => of({ ok: true }) }));
      const joined = lines.join('\n');
      for (const secret of [JWT, SEED, 'sid=abc', 'live_123', ADDRESS]) {
        expect(joined).not.toContain(secret);
      }
    });
  });

  describe('failure path', () => {
    it('an error message holding a seed or token is redacted in the error log', async () => {
      const interceptor = new RequestLoggingInterceptor();
      const lines = captureLogs(interceptor);
      const error = Object.assign(new Error(`signing failed for ${SEED} with Bearer ${JWT}`), { privateKey: SEED });
      await expect(
        lastValueFrom(interceptor.intercept(httpContext({ method: 'GET', url: '/x', headers: {} }), {
          handle: () => throwError(() => error),
        })),
      ).rejects.toBe(error);
      const joined = lines.join('\n');
      expect(joined).not.toContain(SEED);
      expect(joined).not.toContain(JWT);
    });

    it('a circular error payload is logged instead of overflowing the stack', () => {
      const meta: Record<string, unknown> = { token: 'abc', label: 'outer' };
      meta.self = meta;
      meta.list = [meta];
      const out = redactLogValue(meta) as Record<string, unknown>;
      expect(out.token).toBe('[REDACTED]');
      expect(out.self).toBe('[Circular]');
      expect(out.list).toEqual(['[Circular]']);
    });
  });

  describe('retry path', () => {
    it('redaction is deterministic, so a retried request logs byte-identical lines', () => {
      const payload = { investor: ADDRESS, nested: { secret: 'x', note: `seed ${SEED}` } };
      expect(JSON.stringify(redactLogValue(payload))).toBe(JSON.stringify(redactLogValue(payload)));
    });

    it('shared (non-circular) references are redacted at every occurrence', () => {
      const shared = { note: `seed ${SEED}` };
      const out = redactLogValue({ a: shared, b: shared }) as any;
      // Shared is not circular: both copies are redacted, neither is cut.
      expect(out.a).toEqual({ note: 'seed [REDACTED]' });
      expect(out.b).toEqual({ note: 'seed [REDACTED]' });
    });
  });

  describe('authorization path', () => {
    it('authorization and proxy-authorization headers are always redacted', () => {
      const out = redactLogObject({ authorization: `Bearer ${JWT}`, 'proxy-authorization': 'Basic dTpw' });
      expect(out).toEqual({ authorization: '[REDACTED]', 'proxy-authorization': '[REDACTED]' });
    });
  });
});

describe('export redaction (#658)', () => {
  const pipeline = new ExportStreamPipeline();
  const record = (data: Record<string, unknown>, ownerUserId = 'inv-1'): ExportableRecord => ({
    id: 'r1',
    type: 'holding',
    createdAt: new Date(0),
    data,
    ownerUserId,
  });
  const sensitive = {
    holder: 'inv-1',
    profile: { ssn: '123-45-6789', taxId: 'TX-99887766', privateKey: SEED, signingSeed: SEED },
    rows: [{ PassportNumber: 'P1234567', amount: 10 }],
  };

  describe('normal path', () => {
    it('strips identity documents and secrets at any depth and in any letter case for investors', () => {
      const out = pipeline.sanitizeRecordForCaller(record(sensitive), { userId: 'inv-1', role: ExportRole.INVESTOR });
      const text = JSON.stringify(out);
      for (const value of ['123-45-6789', 'TX-99887766', SEED, 'P1234567']) expect(text).not.toContain(value);
      expect((out.data.rows as any[])[0].amount).toBe(10);
    });

    it('mask mode keeps the column but never the secret, and keeps only a short suffix of identifiers', () => {
      const manifest = createRedactionManifest(ExportRole.ISSUER, 'mask');
      const out = pipeline.sanitizeRecordForCaller(record(sensitive), { userId: 'iss-1', role: ExportRole.ISSUER }, 'mask', manifest);
      expect(out.data.profile.ssn).toBe('*******6789');
      expect('privateKey' in out.data.profile).toBe(false);
      expect(JSON.stringify(out)).not.toContain(SEED);
      expect(manifest.totalRedactions).toBeGreaterThan(0);
    });
  });

  describe('failure path', () => {
    it('an unknown role is refused rather than exported unredacted', () => {
      expect(() =>
        pipeline.sanitizeRecordForCaller(record(sensitive), { userId: 'x', role: 'SUPERUSER' as ExportRole }),
      ).toThrow(ForbiddenException);
    });

    it('a __proto__ key in source data cannot pollute the exported copy', () => {
      const poisoned = JSON.parse('{"__proto__": {"polluted": true}, "amount": 1}');
      const out = pipeline.sanitizeRecordForCaller(record(poisoned), { userId: 'inv-1', role: ExportRole.INVESTOR });
      expect(({} as any).polluted).toBeUndefined();
      expect((out.data as any).polluted).toBeUndefined();
    });
  });

  describe('retry path', () => {
    it('a retried export produces the same output and the same manifest', () => {
      const run = () => {
        const manifest = createRedactionManifest(ExportRole.ISSUER, 'mask');
        const out = pipeline.sanitizeRecordForCaller(record(sensitive), { userId: 'iss-1', role: ExportRole.ISSUER }, 'mask', manifest);
        return JSON.stringify({ out, manifest });
      };
      expect(run()).toBe(run());
    });
  });

  describe('authorization path', () => {
    it('an investor cannot export another investor\'s record, or a record with no owner', () => {
      const caller = { userId: 'inv-1', role: ExportRole.INVESTOR };
      expect(() => pipeline.sanitizeRecordForCaller(record(sensitive, 'inv-2'), caller)).toThrow(ForbiddenException);
      const ownerless = { ...record(sensitive), ownerUserId: undefined };
      expect(() => pipeline.sanitizeRecordForCaller(ownerless, caller)).toThrow(ForbiddenException);
    });

    it('even an admin never receives private keys or signing seeds', () => {
      const out = pipeline.sanitizeRecordForCaller(record(sensitive), { userId: 'admin', role: ExportRole.ADMIN });
      expect(JSON.stringify(out)).not.toContain(SEED);
      expect(out.data.profile.ssn).toBe('123-45-6789');
    });
  });
});
