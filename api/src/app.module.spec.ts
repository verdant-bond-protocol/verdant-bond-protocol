import { Test } from '@nestjs/testing';
import { AppModule } from './app.module';

describe('AppModule', () => {
  const prevSecret = process.env.DOCUMENT_CACHE_SECRET;

  beforeAll(() => {
    process.env.DOCUMENT_CACHE_SECRET = process.env.DOCUMENT_CACHE_SECRET || 'test-document-cache-secret';
  });

  afterAll(() => {
    if (prevSecret === undefined) {
      delete process.env.DOCUMENT_CACHE_SECRET;
    } else {
      process.env.DOCUMENT_CACHE_SECRET = prevSecret;
    }
  });

  it('should compile with all dependencies resolvable', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    expect(moduleRef).toBeDefined();
    await moduleRef.close();
  });
});
