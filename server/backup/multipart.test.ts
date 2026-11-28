import { describe, expect, it, vi } from 'vitest';
import { createPgMultipartRepository } from './multipart';

describe('Postgres multipart identity', () => {
  it('uses the internal UUID for part foreign keys and keeps the R2 upload ID opaque', async () => {
    const query = vi.fn(async (_text: string, _values?: unknown[]) => ({ rows: [], rowCount: 0 }));
    const repo = createPgMultipartRepository({ query } as never);
    const internalId = '11111111-1111-4111-8111-111111111111';
    const providerId = 'r2-opaque-upload-id';

    await repo.create({ id: internalId, jobId: 'job-1', artifactId: 'artifact-1', uploadId: providerId, partSize: 5, totalParts: 1, now: 1 });
    await repo.addPart({ multipartId: internalId, partNumber: 1, etag: 'etag', checksum: null, sizeBytes: 5, uploadedAt: 2 });
    await repo.listParts(internalId);
    await repo.markStatus({ multipartId: internalId, status: 'completed', now: 3 });

    expect(query.mock.calls[1]?.[1]?.[0]).toBe(internalId);
    expect(query.mock.calls[2]?.[1]?.[0]).toBe(internalId);
    expect(query.mock.calls[3]?.[1]?.[0]).toBe(internalId);
  });
});
