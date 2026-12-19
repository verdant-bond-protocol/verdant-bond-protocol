import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
  Post,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { CorrelationIdMiddleware } from './correlation-id.middleware';
import {
  CorrelationIdService,
  normalizeCorrelationId,
  resolveRequestCorrelationId,
} from '../services/correlation-id.service';
import { CorrelationIdInterceptor } from '../interceptors/correlation-id.interceptor';
import { RequestLoggingInterceptor } from '../interceptors/request-logging.interceptor';
import { Rfc7807ExceptionFilter } from '../filters/rfc7807-exception.filter';
import { JobQueueService } from '../../workers/services/job-queue.service';
import { RedisService } from '../../common/services/redis.service';
import { JobStatus, JobType } from '../../workers/interfaces/job.interface';

/**
 * End-to-end correlation ids (#657): one id per request, the same in the
 * response header, the problem body, the request log and every job the
 * request enqueues, through failures, auth rejections and job retries.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function memoryRedis() {
  const store = new Map<string, string>();
  const sets = new Map<string, Set<string>>();
  const set = (key: string) => sets.get(key) ?? sets.set(key, new Set()).get(key)!;
  return {
    store,
    get: jest.fn(async (k: string) => store.get(k) ?? null),
    getOrThrow: jest.fn(async (k: string) => store.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => { store.set(k, v); return 'OK'; }),
    setNxValue: jest.fn(async (k: string, v: string) => { if (store.has(k)) return false; store.set(k, v); return true; }),
    del: jest.fn(async (k: string) => { store.delete(k); }),
    expire: jest.fn(async () => true),
    sAdd: jest.fn(async (k: string, v: string) => { set(k).add(v); }),
    sRem: jest.fn(async (k: string, v: string) => { set(k).delete(v); }),
    sMembers: jest.fn(async (k: string) => [...set(k)]),
    sMembersOrThrow: jest.fn(async (k: string) => [...set(k)]),
    acquireLockOrThrow: jest.fn(async () => true),
    releaseLockOrThrow: jest.fn(async () => undefined),
  };
}

@Injectable()
class RequireTokenGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    if (ctx.switchToHttp().getRequest().headers.authorization !== 'Bearer ok') {
      throw new UnauthorizedException('missing token');
    }
    return true;
  }
}

@Controller('probe')
class ProbeController {
  constructor(
    private readonly correlation: CorrelationIdService,
    private readonly jobs: JobQueueService,
  ) {}

  @Get('ok')
  ok() {
    return { seenByHandler: this.correlation.getCurrentId() };
  }

  @Get('boom')
  boom() {
    throw new Error('handler exploded');
  }

  @Get('secure')
  @UseGuards(RequireTokenGuard)
  secure() {
    return { ok: true };
  }

  @Post('enqueue')
  async enqueue() {
    const job = await this.jobs.enqueue({ type: JobType.RECONCILIATION, data: {} });
    return { jobId: job.id, jobCorrelationId: job.correlationId };
  }
}

describe('end-to-end correlation ids (#657)', () => {
  let app: INestApplication;
  let redis: ReturnType<typeof memoryRedis>;
  let jobs: JobQueueService;
  let logs: string[];

  beforeAll(async () => {
    redis = memoryRedis();

    @Module({
      controllers: [ProbeController],
      providers: [
        CorrelationIdService,
        JobQueueService,
        { provide: RedisService, useValue: redis },
        { provide: APP_FILTER, useClass: Rfc7807ExceptionFilter },
        { provide: APP_INTERCEPTOR, useClass: RequestLoggingInterceptor },
        { provide: APP_INTERCEPTOR, useClass: CorrelationIdInterceptor },
      ],
    })
    class ProbeModule implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer.apply(CorrelationIdMiddleware).forRoutes('*');
      }
    }

    const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();
    jobs = moduleRef.get(JobQueueService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    logs = [];
    jest.spyOn(Logger.prototype, 'log').mockImplementation((m: unknown) => {
      logs.push(String(m));
    });
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => {
      logs.push(String(m));
    });
  });

  afterEach(() => jest.restoreAllMocks());

  function loggedIds(): string[] {
    return logs
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line).correlationId)
      .filter(Boolean);
  }

  describe('normal path', () => {
    it('mints one id and uses it for the header, the handler and every log line', async () => {
      const res = await request(app.getHttpServer()).get('/probe/ok').expect(200);
      const id = res.headers['x-correlation-id'];
      expect(id).toMatch(UUID);
      expect(res.body.seenByHandler).toBe(id);
      expect(loggedIds().length).toBeGreaterThan(0);
      expect(new Set(loggedIds())).toEqual(new Set([id]));
    });

    it('echoes a valid caller id, and accepts x-request-id when x-correlation-id is absent', async () => {
      const own = await request(app.getHttpServer()).get('/probe/ok').set('x-correlation-id', 'client-run:42.a_b').expect(200);
      expect(own.headers['x-correlation-id']).toBe('client-run:42.a_b');
      expect(own.body.seenByHandler).toBe('client-run:42.a_b');

      const lb = await request(app.getHttpServer()).get('/probe/ok').set('x-request-id', 'lb-7f3e').expect(200);
      expect(lb.headers['x-correlation-id']).toBe('lb-7f3e');
    });

    it('sets the trace headers without throwing (the old send override was bound to the middleware)', async () => {
      const res = await request(app.getHttpServer()).get('/probe/ok').expect(200);
      expect(res.headers['x-request-duration-ms']).toMatch(/^\d+$/);
      expect(res.headers).toHaveProperty('x-trace-chain');
    });
  });

  describe('unsafe incoming ids are replaced, never echoed', () => {
    it.each([
      ['spaces and quotes', 'abc "def"'],
      ['oversized', 'a'.repeat(129)],
      ['markup injection', 'abc<script>'],
    ])('%s', async (_label, value) => {
      const res = await request(app.getHttpServer()).get('/probe/ok').set('x-correlation-id', value).expect(200);
      expect(res.headers['x-correlation-id']).toMatch(UUID);
      expect(loggedIds()).not.toContain(value);
    });

    it('normalizeCorrelationId rejects CR/LF, arrays and non-strings', () => {
      expect(normalizeCorrelationId('ok-1')).toBe('ok-1');
      expect(normalizeCorrelationId('  padded  ')).toBe('padded');
      expect(normalizeCorrelationId('a\r\nset-cookie: x')).toBeUndefined();
      expect(normalizeCorrelationId(['a', 'b'])).toBeUndefined();
      expect(normalizeCorrelationId(42)).toBeUndefined();
      expect(normalizeCorrelationId('')).toBeUndefined();
    });

    it('resolveRequestCorrelationId prefers the id already resolved for the request', () => {
      const req = { correlationId: 'resolved-1', headers: { 'x-correlation-id': 'header-2' } };
      expect(resolveRequestCorrelationId(req)).toBe('resolved-1');
      expect(resolveRequestCorrelationId({ headers: { 'x-correlation-id': 'bad id' } }, () => 'fresh')).toBe('fresh');
    });
  });

  describe('failure path', () => {
    it('puts the same id in the problem body, the header and the error log', async () => {
      const res = await request(app.getHttpServer()).get('/probe/boom').set('x-correlation-id', 'fail-1').expect(500);
      expect(res.headers['x-correlation-id']).toBe('fail-1');
      expect(res.body.correlationId).toBe('fail-1');
      expect(loggedIds()).toContain('fail-1');
      expect(new Set(loggedIds())).toEqual(new Set(['fail-1']));
    });

    it('a failed request without an incoming id still gets one id everywhere', async () => {
      const res = await request(app.getHttpServer()).get('/probe/boom').expect(500);
      expect(res.headers['x-correlation-id']).toMatch(UUID);
      expect(res.body.correlationId).toBe(res.headers['x-correlation-id']);
    });
  });

  describe('authorization path', () => {
    it('a request rejected by a guard (before any interceptor runs) still carries its id', async () => {
      const res = await request(app.getHttpServer()).get('/probe/secure').set('x-correlation-id', 'auth-1').expect(401);
      expect(res.headers['x-correlation-id']).toBe('auth-1');
      expect(res.body.correlationId).toBe('auth-1');
    });

    it('the authorization header itself never reaches the request log', async () => {
      await request(app.getHttpServer()).get('/probe/secure').set('authorization', 'Bearer ok').expect(200);
      expect(logs.join('\n')).not.toContain('Bearer ok');
    });
  });

  describe('retry path', () => {
    it('a job enqueued by a request inherits its id and keeps it through retries and dead-lettering', async () => {
      const res = await request(app.getHttpServer()).post('/probe/enqueue').set('x-correlation-id', 'job-origin-9').expect(201);
      expect(res.body.jobCorrelationId).toBe('job-origin-9');

      const read = () => JSON.parse(redis.store.get(`job:${res.body.jobId}`)!);

      expect(await jobs.markFailure(res.body.jobId, 'transient')).toBe(true);
      expect(read().correlationId).toBe('job-origin-9');
      expect(read().retries).toBe(1);

      while (await jobs.markFailure(res.body.jobId, 'still failing')) { /* exhaust retries */ }
      expect(read().status).toBe(JobStatus.DEAD_LETTER);
      expect(read().correlationId).toBe('job-origin-9');
    });

    it('a retried HTTP request with the same id is correlated with the first attempt', async () => {
      const first = await request(app.getHttpServer()).get('/probe/boom').set('x-correlation-id', 'retry-7').expect(500);
      const second = await request(app.getHttpServer()).get('/probe/ok').set('x-correlation-id', 'retry-7').expect(200);
      expect(first.body.correlationId).toBe(second.headers['x-correlation-id']);
    });

    it('an explicit producer id wins over the request id; a malformed one is refused at admission', async () => {
      const explicit = await jobs.enqueue({ type: JobType.RECONCILIATION, data: {}, correlationId: 'producer-1' });
      expect(explicit.correlationId).toBe('producer-1');
      await expect(
        jobs.enqueue({ type: JobType.RECONCILIATION, data: {}, correlationId: 'has\nnewline' }),
      ).rejects.toThrow();
    });
  });
});
