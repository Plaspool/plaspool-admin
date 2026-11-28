import { describe, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import type { S3Client } from '@aws-sdk/client-s3';
import { createBackupR2Store } from './backup-r2';

function setup() {
  const send = vi.fn();
  const client = { send } as unknown as S3Client;
  const signUrl = vi.fn(async () => 'https://upload.test/part');
  const store = createBackupR2Store({ client, bucket: 'backups', signUrl });
  return { send, signUrl, store };
}

describe('isolated backup R2 store', () => {
  it('creates a multipart upload with server-generated key policy', async () => {
    const { send, store } = setup();
    send.mockResolvedValueOnce({ UploadId: 'upload-1' });

    const upload = await store.createUpload({ key: 'db-exports/v1/artifact-1', contentType: 'application/octet-stream', totalBytes: 12 * 1024 * 1024 });

    expect(upload).toEqual({ uploadId: 'upload-1', partSize: 5 * 1024 * 1024, totalParts: 3 });
    expect(send.mock.calls[0]?.[0].input).toMatchObject({
      Bucket: 'backups',
      Key: 'db-exports/v1/artifact-1',
      ContentType: 'application/octet-stream',
    });
  });

  it('signs a part without allowing key or upload-id changes', async () => {
    const { send, signUrl, store } = setup();
    send.mockResolvedValueOnce({ UploadId: 'upload-1' });
    await store.createUpload({ key: 'db-exports/v1/artifact-1', contentType: 'application/octet-stream', totalBytes: 6 * 1024 * 1024 });

    const signed = await store.signPart({ key: 'db-exports/v1/artifact-1', uploadId: 'upload-1', partNumber: 1, checksumSha256: 'checksum' });

    expect(signed.url).toBe('https://upload.test/part');
    expect(signed.headers['x-amz-checksum-sha256']).toBe('checksum');
    expect(signUrl).toHaveBeenCalledTimes(1);
  });

  it('completes and aborts multipart uploads idempotently at the command boundary', async () => {
    const { send, store } = setup();
    send.mockResolvedValueOnce({ UploadId: 'upload-1' });
    await store.createUpload({ key: 'db-exports/v1/artifact-1', contentType: 'application/octet-stream', totalBytes: 6 * 1024 * 1024 });
    send.mockResolvedValueOnce({});
    await store.completeUpload({ key: 'db-exports/v1/artifact-1', uploadId: 'upload-1', parts: [{ partNumber: 1, etag: 'etag-1' }, { partNumber: 2, etag: 'etag-2' }] });
    send.mockResolvedValueOnce({});
    await store.abortUpload({ key: 'db-exports/v1/artifact-1', uploadId: 'upload-1' });

    const complete = send.mock.calls[1]?.[0].input;
    const abort = send.mock.calls[2]?.[0].input;
    expect(complete.MultipartUpload.Parts).toEqual([
      { PartNumber: 1, ETag: 'etag-1' },
      { PartNumber: 2, ETag: 'etag-2' },
    ]);
    expect(abort).toMatchObject({ Bucket: 'backups', Key: 'db-exports/v1/artifact-1', UploadId: 'upload-1' });
  });

  it('surfaces lost uploads distinctly', async () => {
    const { send, store } = setup();
    send.mockRejectedValueOnce(Object.assign(new Error('lost'), { name: 'NoSuchUpload' }));

    await expect(store.listParts({ key: 'db-exports/v1/artifact-1', uploadId: 'missing' })).rejects.toThrow(/lost/i);
  });

  it('paginates multipart parts and returns them in part-number order', async () => {
    const { send, store } = setup();
    send
      .mockResolvedValueOnce({
        Parts: [{ PartNumber: 2, ETag: 'etag-2', Size: 1024 }],
        IsTruncated: true,
        NextPartNumberMarker: '2',
      })
      .mockResolvedValueOnce({
        Parts: [{ PartNumber: 1, ETag: 'etag-1', Size: 5 * 1024 * 1024 }],
        IsTruncated: false,
      });

    await expect(store.listParts({ key: 'db-exports/v1/artifact-1', uploadId: 'upload-1' })).resolves.toEqual([
      { partNumber: 1, etag: 'etag-1', sizeBytes: 5 * 1024 * 1024 },
      { partNumber: 2, etag: 'etag-2', sizeBytes: 1024 },
    ]);
    expect(send.mock.calls[1]?.[0].input).toMatchObject({ PartNumberMarker: '2' });
  });

  it('reads the assembled object size and treats only missing objects as absent', async () => {
    const { send, store } = setup();
    send
      .mockResolvedValueOnce({ ContentLength: 6 * 1024 * 1024 })
      .mockRejectedValueOnce(Object.assign(new Error('missing'), { name: 'NotFound' }))
      .mockRejectedValueOnce(new Error('provider unavailable'));

    await expect(store.headObject('db-exports/v1/artifact-1')).resolves.toEqual({ sizeBytes: 6 * 1024 * 1024 });
    await expect(store.headObject('db-exports/v1/missing')).resolves.toBeNull();
    await expect(store.headObject('db-exports/v1/unavailable')).rejects.toThrow('provider unavailable');
  });

  it('returns a streaming body for downloads', async () => {
    const { send, store } = setup();
    send.mockResolvedValueOnce({ Body: Readable.from([Buffer.from('archive')]) });

    const stream = await store.getObjectStream('db-exports/v1/artifact-1');
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('archive');
  });

  it('rejects invalid part sizes and keys', async () => {
    const { store } = setup();
    await expect(store.createUpload({ key: '../escape', contentType: 'application/octet-stream', totalBytes: 1 })).rejects.toThrow(/key/i);
    await expect(store.createUpload({ key: 'db-exports/v1/artifact-1', contentType: 'application/octet-stream', totalBytes: 60_000_000_000 })).rejects.toThrow(/part/i);
  });
});
