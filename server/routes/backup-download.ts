import { Hono } from 'hono';
import { Readable } from 'node:stream';
import { pathParam } from '../middleware/errors';
import type { ArtifactRepository } from '../backup/artifacts';
import type { BackupAuditSink } from '../backup/audit';
import { hashDownloadToken, verifyDownloadToken } from '../backup/tokens';
import type { BackupR2Store } from '../storage/backup-r2';

export interface BackupDownloadDeps {
  artifactRepository: ArtifactRepository;
  artifacts: BackupR2Store;
  audit: BackupAuditSink;
  clock?: () => number;
}

export function createBackupDownloadRoutes(deps: BackupDownloadDeps): Hono {
  const routes = new Hono();
  routes.get('/:jobId/:artifactId', async (c) => {
    const jobId = pathParam(c, 'jobId');
    const artifactId = pathParam(c, 'artifactId');
    const token = c.req.query('token');
    if (!token) return c.json({ error: 'gone' }, 404);
    const artifact = await deps.artifactRepository.get(artifactId);
    if (!artifact || artifact.jobId !== jobId || !artifact.tokenHash) return c.json({ error: 'gone' }, 404);
    if (!verifyDownloadToken(token, { jobId, artifactId, action: 'download', expiresAt: artifact.expiresAt })) {
      return c.json({ error: 'gone' }, 404);
    }
    const consumed = await deps.artifactRepository.consumeToken({
      jobId,
      artifactId,
      tokenHash: hashDownloadToken(token),
      now: (deps.clock ?? Date.now)(),
    });
    if (!consumed) return c.json({ error: 'gone' }, 404);
    await deps.audit.record({ action: 'backup.download.redeemed', jobId, artifactId });
    const stream = await deps.artifacts.getObjectStream(artifact.objectKey);
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      status: 200,
      headers: {
        'content-type': artifact.contentType,
        'content-disposition': `attachment; filename="plaspool-${artifactId}.dbarchive"`,
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'x-robots-tag': 'noindex, nofollow',
      },
    });
  });
  return routes;
}
