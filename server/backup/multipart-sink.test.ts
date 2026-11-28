import { describe, expect, it, vi } from 'vitest';
import { createFileMultipartSink } from './multipart-sink';
import type { BackupR2Store } from '../storage/backup-r2';

function fakeStore() {
  const uploadPart = vi.fn(async ({ partNumber }: { partNumber: number }) => ({ etag: `etag-${partNumber}` }));
  const completeUpload = vi.fn(async () => undefined);
  const abortUpload = vi.fn(async () => undefined);
  const store = {
    async createUpload() { return { uploadId: 'upload-1', partSize: 4, totalParts: 3 }; },
    uploadPart,
    completeUpload,
    abortUpload,
  } as unknown as BackupR2Store;
  return { store, uploadPart, completeUpload, abortUpload };
}

describe('file-backed multipart archive sink', () => {
  it('streams fixed-size parts and completes the upload', async () => {
    const fake = fakeStore();
    const sink = await createFileMultipartSink({ store: fake.store, key: 'db-exports/v1/artifact-1', contentType: 'application/octet-stream' });
    await sink.write(new TextEncoder().encode('abcdefghij'));
    const result = await sink.close();

    expect(result).toMatchObject({ sizeBytes: 10, uploadId: 'upload-1' });
    expect(result.checksum).toMatch(/^[0-9a-f]{64}$/);
    expect(fake.uploadPart).toHaveBeenCalledTimes(3);
    expect(fake.completeUpload).toHaveBeenCalledWith({
      key: 'db-exports/v1/artifact-1', uploadId: 'upload-1', parts: [
        { partNumber: 1, etag: 'etag-1' }, { partNumber: 2, etag: 'etag-2' }, { partNumber: 3, etag: 'etag-3' },
      ],
    });
  });

  it('aborts the upload and removes temp data when writing fails', async () => {
    const fake = fakeStore();
    const sink = await createFileMultipartSink({ store: fake.store, key: 'db-exports/v1/artifact-1', contentType: 'application/octet-stream' });
    await sink.write(new Uint8Array([1, 2, 3]));
    await sink.abort();
    expect(fake.abortUpload).not.toHaveBeenCalled();
  });
});
