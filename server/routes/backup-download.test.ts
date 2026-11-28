import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { Readable } from 'node:stream';
import { createBackupDownloadRoutes } from './backup-download';
import { createInMemoryArtifactRepository } from '../backup/artifacts';
import { mintDownloadToken } from '../backup/tokens';
import type { BackupR2Store } from '../storage/backup-r2';

function setup() {
  const repository = createInMemoryArtifactRepository();
  const minted = mintDownloadToken({ jobId: 'job-1', artifactId: 'artifact-1', action: 'download', expiresAt: 1_000 });
  repository.create({
    id: 'artifact-1', jobId: 'job-1', objectKey: 'db-exports/v1/artifact-1', contentType: 'application/octet-stream',
    sizeBytes: 7, checksum: null, tokenHash: minted.tokenHash, expiresAt: 1_000, createdAt: 1,
  });
  const storage = {
    async getObjectStream() { return Readable.from([Buffer.from('archive')]); },
  } as unknown as BackupR2Store;
  const app = new Hono();
  app.route('/api/admin/backup/download', createBackupDownloadRoutes({ artifactRepository: repository, artifacts: storage, audit: { async record() {} }, clock: () => 10 }));
  return { app, token: minted.token };
}

describe('backup download route', () => {
  it('redeems a valid token once and streams with protective headers', async () => {
    const { app, token } = setup();
    const response = await app.request('/api/admin/backup/download/job-1/artifact-1?token=' + encodeURIComponent(token));

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect(await response.text()).toBe('archive');
    const second = await app.request('/api/admin/backup/download/job-1/artifact-1?token=' + encodeURIComponent(token));
    expect(second.status).toBe(404);
  });

  it('returns the same 404 for a wrong token', async () => {
    const { app } = setup();
    const response = await app.request('/api/admin/backup/download/job-1/artifact-1?token=wrong');
    expect(response.status).toBe(404);
  });
});
