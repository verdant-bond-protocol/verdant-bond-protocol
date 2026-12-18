import { Injectable, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';
import { CorrelationIdService } from '../services/correlation-id.service';

const CORRELATION_ID_HEADER = 'x-correlation-id';
const TRACE_ID_HEADER = 'x-trace-id';

@Injectable()
export class CorrelationIdMiddleware implements NestMiddleware {
  private readonly logger = new Logger(CorrelationIdMiddleware.name);

  constructor(private readonly correlationIdService: CorrelationIdService) {}

  use(req: Request, res: Response, next: NextFunction) {
    const incomingCorrelationId =
      (req.headers[CORRELATION_ID_HEADER] as string) || undefined;
    const incomingTraceId = (req.headers[TRACE_ID_HEADER] as string) || undefined;

    const context = this.correlationIdService.createContext(
      incomingCorrelationId,
      incomingTraceId,
    );

    res.setHeader(CORRELATION_ID_HEADER, context.correlationId);

    this.correlationIdService.setContext(context);

    const originalSend = res.send;
    res.send = function (data: any) {
      const traceInfo = this.correlationIdService.getTraceInfo();
      this.setHeader('x-trace-chain', traceInfo.traceChain.join(','));
      this.setHeader('x-request-duration-ms', traceInfo.duration.toString());

      return originalSend.call(this, data);
    }.bind(this);

    next();
  }
}
