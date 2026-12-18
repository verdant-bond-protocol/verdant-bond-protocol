import { Test, TestingModule } from '@nestjs/testing';
import { CorrelationIdService } from './correlation-id.service';

describe('CorrelationIdService', () => {
  let service: CorrelationIdService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [CorrelationIdService],
    }).compile();

    service = module.get<CorrelationIdService>(CorrelationIdService);
  });

  it('should generate unique correlation IDs', () => {
    const id1 = service.generateId();
    const id2 = service.generateId();
    expect(id1).not.toEqual(id2);
  });

  it('should create context with correlation ID', () => {
    const id = 'test-correlation-id';
    const context = service.createContext(id);
    expect(context.correlationId).toEqual(id);
    expect(context.traceChain).toEqual([]);
    expect(context.startTime).toBeGreaterThan(0);
  });

  it('should track trace chain', () => {
    const context = service.createContext('test-id');
    service.setContext(context);
    service.addTraceStep('step-1');
    service.addTraceStep('step-2');
    const info = service.getTraceInfo();
    expect(info.traceChain).toEqual(['step-1', 'step-2']);
  });

  it('should calculate duration', async () => {
    const context = service.createContext('test-id');
    service.setContext(context);
    await new Promise((resolve) => setTimeout(resolve, 10));
    const duration = service.getDuration();
    expect(duration).toBeGreaterThanOrEqual(10);
  });

  it('should execute with context', async () => {
    const context = service.createContext('test-id');
    const result = await service.withContext(context, async () => {
      return service.getCurrentId();
    });
    expect(result).toEqual('test-id');
  });
});
