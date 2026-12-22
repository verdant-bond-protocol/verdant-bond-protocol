import { IdempotencyInterceptor } from '../interceptors/idempotency.interceptor';
import { IdempotencyService } from './idempotency.service';
import { ExecutionContext, ConflictException } from '@nestjs/common';
import { defer, lastValueFrom, of } from 'rxjs';
import { delay } from 'rxjs/operators';

function makeContext(key: string, body: unknown): ExecutionContext {
  const request: any = { method: 'POST', url: '/bonds/1/subscribe', originalUrl: '/bonds/1/subscribe', body, headers: { 'idempotency-key': key } };
  const response: any = { statusCode: 200 };
  return {
    switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }),
    getHandler: () => ({}),
    getClass: () => ({}),
  } as unknown as ExecutionContext;
}

describe('Idempotency duplicate-submission concurrency coverage (#731)', () => {
  it('allows only one in-flight mutation for same key; concurrent duplicate gets in-progress conflict', async () => {
    const redisStore = new Map<string, string>();
    const redis: any = {
      get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
      setNxValue: jest.fn(async (k: string, v: string) => {
        if (redisStore.has(k)) return false;
        redisStore.set(k, v);
        return true;
      }),
      setEx: jest.fn(async (k: string, _ttl: number, v: string) => { redisStore.set(k, v); }),
      del: jest.fn(async (k: string) => { redisStore.delete(k); }),
    };
    const svc = new IdempotencyService(redis);
    const interceptor = new IdempotencyInterceptor({ getAllAndOverride: () => true } as any, svc);
    const body = { amount: 10 };
    const fp = IdempotencyService.fingerprintOf('POST', '/bonds/1/subscribe', body);

    let executions = 0;
    const handler = {
      handle: () => defer(() => {
        executions += 1;
        return of({ ok: true, executions }).pipe(delay(10));
      }),
    };

    const p1 = lastValueFrom(await interceptor.intercept(makeContext('k1', body), handler as any));
    await expect(async () => interceptor.intercept(makeContext('k1', body), handler as any)).rejects.toBeInstanceOf(ConflictException);
    const r1 = await p1;
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(r1).toEqual({ ok: true, executions: 1 });
    expect(executions).toBe(1);

    // retry after success returns original result (no second execution)
    const obs2 = await interceptor.intercept(makeContext('k1', body), { handle: jest.fn(() => of({ ok: true, executions: 999 })) } as any);
    expect(await lastValueFrom(obs2)).toEqual({ ok: true, executions: 1 });
    expect(svc).toBeTruthy();
    expect(fp).toBeTruthy();
  });

  it('rejects same key with different payload (authorization/conflict-safe boundary)', async () => {
    const redisStore = new Map<string, string>();
    const redis: any = {
      get: jest.fn(async (k: string) => redisStore.get(k) ?? null),
      setNxValue: jest.fn(async (k: string, v: string) => { if (redisStore.has(k)) return false; redisStore.set(k, v); return true; }),
      setEx: jest.fn(async (k: string, _ttl: number, v: string) => { redisStore.set(k, v); }),
      del: jest.fn(async (k: string) => { redisStore.delete(k); }),
    };
    const svc = new IdempotencyService(redis);
    const interceptor = new IdempotencyInterceptor({ getAllAndOverride: () => true } as any, svc);
    const handler = { handle: () => of({ ok: true }) };

    await lastValueFrom(await interceptor.intercept(makeContext('k2', { amount: 1 }), handler as any));
    await expect(interceptor.intercept(makeContext('k2', { amount: 2 }), handler as any)).rejects.toBeInstanceOf(ConflictException);
  });
});
