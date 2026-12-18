import {
  Injectable,
  NestInterceptor,
  ExecutionContext,
  CallHandler,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { tap } from 'rxjs/operators';
import { CorrelationIdService } from '../services/correlation-id.service';

@Injectable()
export class CorrelationIdInterceptor implements NestInterceptor {
  constructor(private readonly correlationIdService: CorrelationIdService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();
    const correlationId =
      this.correlationIdService.getCurrentId() || this.correlationIdService.generateId();

    if (req.headers) {
      req.headers['x-correlation-id'] = correlationId;
    }

    return next.handle().pipe(
      tap(() => {
        const traceInfo = this.correlationIdService.getTraceInfo();
        const res = context.switchToHttp().getResponse();
        res.set('x-correlation-id', traceInfo.correlationId);
        res.set('x-trace-chain', traceInfo.traceChain.join(','));
      }),
    );
  }
}
