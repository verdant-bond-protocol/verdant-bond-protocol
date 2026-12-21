import { GUARDS_METADATA } from '@nestjs/common/constants';
import { JwtAuthGuard } from '../common/guards/jwt-auth.guard';
import { AuthenticatedRequest } from '../common/interfaces/authenticated-request.interface';
import { IMPORT_ADMIN_ROLE, ImportsService } from './imports.service';
import { ImportsController } from './imports.controller';

const req = {
  user: { walletAddress: 'GADMIN', roles: [IMPORT_ADMIN_ROLE] },
} as unknown as AuthenticatedRequest;

describe('ImportsController', () => {
  let service: jest.Mocked<
    Pick<ImportsService, 'startImport' | 'listImports' | 'getImport' | 'cancelImport' | 'retryImport'>
  >;
  let controller: ImportsController;

  beforeEach(() => {
    service = {
      startImport: jest.fn(),
      listImports: jest.fn().mockReturnValue([]),
      getImport: jest.fn(),
      cancelImport: jest.fn(),
      retryImport: jest.fn(),
    };
    controller = new ImportsController(service as unknown as ImportsService);
  });

  it('guards routes with JwtAuthGuard', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, ImportsController)).toEqual([JwtAuthGuard]);
  });

  it('delegates start, list, get, cancel, and retry to ImportsService', async () => {
    const row = { externalId: 'ext-1', amount: 100, targetAddress: 'GADDR1' };
    await controller.start({ rows: [row], chunkSize: 10 }, req);
    expect(service.startImport).toHaveBeenCalledWith('GADMIN', [row], { chunkSize: 10 });

    controller.list(req);
    expect(service.listImports).toHaveBeenCalledTimes(1);

    controller.get('op-1');
    expect(service.getImport).toHaveBeenCalledWith('op-1');

    controller.cancel('op-1', req);
    expect(service.cancelImport).toHaveBeenCalledWith('op-1', {
      userId: 'GADMIN',
      role: IMPORT_ADMIN_ROLE,
    });

    await controller.retry('op-1', req);
    expect(service.retryImport).toHaveBeenCalledWith('op-1', {
      userId: 'GADMIN',
      role: IMPORT_ADMIN_ROLE,
    });
  });
});
