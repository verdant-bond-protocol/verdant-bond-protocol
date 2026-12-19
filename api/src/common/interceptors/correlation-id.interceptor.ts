import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { CorrelationIdService, resolveRequestCorrelationId } from '../services/correlation-id.service';

@Injectable()
export class CorrelationIdInterceptor implements NestInterceptor {
  constructor(private readonly correlationIdService: CorrelationIdService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();
    // The id the middleware resolved, not the ALS store: getCurrentId()
    // returns the string 'unknown' when no context is active, which used to
    // overwrite the caller's header.
    const correlationId = resolveRequestCorrelationId(req, () => this.correlationIdService.generateId());
    req.correlationId = correlationId;
    if (req.headers) {
      req.headers['x-correlation-id'] = correlationId;
    }

    return next.handle().pipe(
      tap(() => {
        const traceInfo = this.correlationIdService.getTraceInfo();
        const res = context.switchToHttp().getResponse();
        res.set('x-correlation-id', correlationId);
        res.set('x-trace-chain', traceInfo.traceChain.join(','));
      }),
    );
  }
}
