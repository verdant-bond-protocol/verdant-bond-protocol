import { Injectable, Logger } from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { AsyncLocalStorage } from 'async_hooks';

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
    const id = correlationId || this.generateId();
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
