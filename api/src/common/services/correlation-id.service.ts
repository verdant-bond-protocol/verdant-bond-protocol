import { Injectable, Logger } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { AsyncLocalStorage } from 'async_hooks';

/**
 * Request headers a caller may use to supply a correlation id, in priority
 * order. `x-request-id` is what most load balancers and proxies set.
 */
export const CORRELATION_ID_HEADERS = ['x-correlation-id', 'x-request-id'] as const;

/** Letters, digits and `._:-`, at most 128 characters (#657). */
const SAFE_CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * An incoming correlation id, if it is safe to echo into response headers,
 * logs and job payloads; otherwise `undefined` so the caller mints a new one.
 *
 * Anything else (CR/LF, spaces, quotes, control characters, oversized
 * values, repeated headers that Node joins into an array) is rejected
 * rather than truncated or cleaned: a cleaned id no longer matches what the
 * caller logged on their side, which defeats the point of correlating.
 */
export function normalizeCorrelationId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return SAFE_CORRELATION_ID.test(trimmed) ? trimmed : undefined;
}

/**
 * The correlation id for an HTTP request, resolved once (#657).
 *
 * The middleware calls this first and stores the result on
 * `request.correlationId`; every later caller (the request logger, the
 * problem-details filter, guards, job producers) gets that same value back,
 * so the response header, every log line and the error body agree.
 */
export function resolveRequestCorrelationId(request: any, generate: () => string = uuidv4): string {
  const existing = normalizeCorrelationId(request?.correlationId);
  if (existing) return existing;
  for (const header of CORRELATION_ID_HEADERS) {
    const candidate = normalizeCorrelationId(request?.headers?.[header]);
    if (candidate) return candidate;
  }
  return generate();
}

export interface CorrelationContext {
  correlationId: string;
  traceChain: string[];
  startTime: number;
}

@Injectable()
export class CorrelationIdService {
  private readonly logger = new Logger(CorrelationIdService.name);
  private readonly asyncLocalStorage = new AsyncLocalStorage<CorrelationContext>();

  generateId(): string {
    return uuidv4();
  }

  createContext(
    correlationId?: string,
    parentTraceId?: string,
  ): CorrelationContext {
    const id = normalizeCorrelationId(correlationId) ?? this.generateId();
    const traceChain = parentTraceId ? [parentTraceId] : [];
    return {
      correlationId: id,
      traceChain,
      startTime: Date.now(),
    };
  }

  setContext(context: CorrelationContext): void {
    this.asyncLocalStorage.enterWith(context);
  }

  getContext(): CorrelationContext | undefined {
    return this.asyncLocalStorage.getStore();
  }

  getCurrentId(): string {
    return this.getContext()?.correlationId ?? 'unknown';
  }

  addTraceStep(stepId: string): void {
    const context = this.getContext();
    if (context) {
      context.traceChain.push(stepId);
    }
  }

  getDuration(): number {
    const context = this.getContext();
    return context ? Date.now() - context.startTime : 0;
  }

  getTraceInfo(): {
    correlationId: string;
    traceChain: string[];
    duration: number;
  } {
    const context = this.getContext();
    return {
      correlationId: context?.correlationId ?? 'unknown',
      traceChain: context?.traceChain ?? [],
      duration: this.getDuration(),
    };
  }

  withContext<T>(
    context: CorrelationContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.asyncLocalStorage.run(context, fn);
  }
}
