import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
  Logger,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import * as crypto from 'crypto';
import { resolveRequestCorrelationId } from '../services/correlation-id.service';

const REDACTED = '[REDACTED]';
/**
 * Keys whose values are never logged. #658 added cookies, API keys, seeds,
 * mnemonics, sessions and credentials: `cookie` and `x-api-key` request
 * headers used to be logged verbatim.
 */
const SENSITIVE_KEY_PATTERN =
  /(authorization|token|secret|signature|signed|xdr|private|password|transaction|tx|cookie|api[-_]?key|seed|mnemonic|session|credential)/i;
const STELLAR_ADDRESS_PATTERN = /\bG[A-Z2-7]{20,60}\b/g;
/**
 * Secrets that turn up inside free text (error messages, URLs, notes) under
 * a harmless key, so key-based redaction never sees them (#658).
 */
const INLINE_SECRET_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // Stellar secret seed: S + 55 base32 characters.
  [/\bS[A-Z2-7]{55}\b/g, REDACTED],
  // Bearer credentials, e.g. an Authorization header echoed into a message.
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, `Bearer ${REDACTED}`],
  // JSON Web Tokens, with or without the Bearer prefix.
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, REDACTED],
];
const CIRCULAR = '[Circular]';

function redactString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of INLINE_SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out.replace(STELLAR_ADDRESS_PATTERN, (match) => `${match.slice(0, 6)}...${match.slice(-4)}`);
}

export function redactLogValue(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return redactString(value);
  }
  if (value && typeof value === 'object') {
    // A circular structure (an error holding its request, a socket) used to
    // recurse until the stack overflowed, inside the error-logging path.
    // `seen` holds only the current path's ancestors, so an object shared by
    // two siblings is redacted at both places; only a true cycle is cut.
    if (seen.has(value)) return CIRCULAR;
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value.map((item) => redactLogValue(item, seen));
      }
      return redactLogObject(value as Record<string, unknown>, seen);
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

export function redactLogObject(
  input: Record<string, unknown>,
  seen: WeakSet<object> = new WeakSet(),
): Record<string, unknown> {
  const isRoot = !seen.has(input);
  seen.add(input);
  const out = Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        return [key, REDACTED];
      }
      return [key, redactLogValue(value, seen)];
    }),
  );
  if (isRoot) seen.delete(input);
  return out;
}

/**
 * The request's correlation id: the one the middleware already resolved, else
 * a valid `x-correlation-id` / `x-request-id`, else a new UUID (#657).
 */
export function resolveCorrelationId(request: any): string {
  return resolveRequestCorrelationId(request, () => crypto.randomUUID());
}

@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const request = context.switchToHttp().getRequest();
    const response = context.switchToHttp().getResponse();
    const requestId = resolveCorrelationId(request);
    request.requestId = requestId;
    request.correlationId = requestId;
    response?.setHeader?.('x-correlation-id', requestId);

    const start = Date.now();
    this.logger.log(
      JSON.stringify({
        event: 'http_request',
        correlationId: requestId,
        method: request.method,
        url: redactLogValue(request.url),
        body: redactLogValue(request.body),
        headers: redactLogObject(request.headers ?? {}),
      }),
    );

    return next.handle().pipe(
      tap({
        next: () =>
          this.logger.log(
            JSON.stringify({
              event: 'http_response',
              correlationId: requestId,
              durationMs: Date.now() - start,
            }),
          ),
        error: (err) =>
          this.logger.error(
            JSON.stringify({
              event: 'http_error',
              correlationId: requestId,
              durationMs: Date.now() - start,
              error: redactLogValue(err?.message),
              meta: redactLogValue(err),
            }),
            err.stack,
          ),
      }),
    );
  }
}
