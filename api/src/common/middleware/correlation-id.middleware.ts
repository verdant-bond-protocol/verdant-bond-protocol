import { Injectable, NestMiddleware } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import {
  CorrelationIdService,
  normalizeCorrelationId,
  resolveRequestCorrelationId,
} from '../services/correlation-id.service';

const CORRELATION_ID_HEADER = 'x-correlation-id';
const TRACE_ID_HEADER = 'x-trace-id';

/**
 * First thing every request passes through (#657): resolves its correlation
 * id once, before guards run, so a request rejected by authentication or rate
 * limiting still carries the id in its response header and problem body.
 */
@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  constructor(private readonly correlationIdService: CorrelationIdService) {}

  use(req: Request, res: Response, next: NextFunction) {
    const correlationId = resolveRequestCorrelationId(req, () => this.correlationIdService.generateId());
    const incomingTraceId = normalizeCorrelationId(req.headers[TRACE_ID_HEADER]);
    const context = this.correlationIdService.createContext(correlationId, incomingTraceId);

    const request = req as Request & { correlationId?: string; requestId?: string };
    request.correlationId = context.correlationId;
    request.requestId = context.correlationId;
    res.setHeader(CORRELATION_ID_HEADER, context.correlationId);

    const service = this.correlationIdService;
    const originalSend = res.send;
    res.send = function (this: Response, data?: any) {
      if (!this.headersSent) {
        this.setHeader('x-trace-chain', context.traceChain.join(','));
        this.setHeader('x-request-duration-ms', String(Date.now() - context.startTime));
      }
      return originalSend.call(this, data);
    } as Response['send'];

    // run() rather than enterWith(): the context belongs to this request's
    // async chain only and cannot leak into whatever the event loop runs next.
    service.withContext(context, async () => next());
  }
}
