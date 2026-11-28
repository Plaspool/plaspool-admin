import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppEnv } from '../app-env';
import { currentUser } from '../app-env';
import { ForbiddenError } from '../middleware/errors';
import { requireOwner } from '../middleware/session';
import { pathParam, readJson, toResponse } from '../middleware/errors';
import type { BackupDeps } from '../backup/deps';
import { JobConflictError, type BackupJob } from '../backup/jobs';
import { verifyReauthChallenge } from '../backup/reauth';

const ReauthBody = z.object({}).strict();
const VerifyReauthBody = z.object({ code: z.string().regex(/^\d{6}$/) }).strict();
const CreateExportBody = z.object({
  idempotencyKey: z.string().min(1).max(200),
  includeSecrets: z.boolean().default(false),
}).strict();
const CreateImportBody = z.object({ idempotencyKey: z.string().min(1).max(200) }).strict();
const RunBody = z.object({ passphrase: z.string().min(14).max(256) }).strict();
const UploadInitBody = z.object({ sizeBytes: z.number().int().positive().max(5 * 1024 ** 4) }).strict();
const UploadPartBody = z.object({
  etag: z.string().min(1).max(300),
  checksum: z.string().max(200).optional(),
  sizeBytes: z.number().int().positive(),
}).strict();

function publicJob(job: BackupJob) {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    requestedBy: { ...job.requestedBy },
    requestedEmail: job.requestedEmail,
    includeSecrets: job.includeSecrets,
    version: job.version,
    attempts: job.attempts,
    archiveId: job.archiveId,
    artifactId: job.artifactId,
    stagingSchema: job.stagingSchema,
    candidateSchema: job.candidateSchema,
    errorCode: job.errorCode,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function conflict(c: Context<AppEnv>, error: unknown): Response | null {
  if (error instanceof JobConflictError) {
    return c.json({ error: 'precondition_failed', operation: error.code }, 409);
  }
  return null;
}

export function createDatabaseBackupRoutes(deps: BackupDeps): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const clock = deps.clock ?? Date.now;
  const requireRecent: MiddlewareHandler<AppEnv> = async (c, next) => {
    const user = currentUser(c);
    if (!await deps.reauth.hasRecentGrant(user.id, clock())) {
      throw new ForbiddenError('reauthentication_required');
    }
    await next();
  };

  routes.post('/reauth', requireOwner(), async (c) => {
    const user = currentUser(c);
    await readJson(c, ReauthBody);
    if (await deps.reauth.countRecentChallenges(user.id, clock(), 60_000) >= 5) {
      return c.json({ error: 'rate_limited', retryAfter: 60 }, 429);
    }
    const challenge = await deps.reauth.createChallenge(user.id, clock(), 10 * 60 * 1000);
    await deps.mailer.send({
      to: user.email,
      subject: 'Your PlaSpool database backup verification code',
      text: `Your verification code is ${challenge.code}. It expires in 10 minutes. Do not share it.`,
      html: `<p>Your verification code is <strong>${challenge.code}</strong>. It expires in 10 minutes. Do not share it.</p>`,
    });
    await deps.audit.record({ action: 'backup.reauth.requested', actorUserId: user.id });
    return c.json({ ok: true, expiresAt: clock() + 10 * 60 * 1000 }, 202);
  });

  routes.post('/reauth/verify', requireOwner(), async (c) => {
    const user = currentUser(c);
    const { code } = await readJson(c, VerifyReauthBody);
    const grant = await verifyReauthChallenge(deps.reauth, user.id, code, clock(), { grantTtlMs: 10 * 60 * 1000 });
    await deps.audit.record({ action: 'backup.reauth.verified', actorUserId: user.id, metadata: { grantId: grant.id } });
    return c.json({ ok: true, expiresAt: grant.expiresAt });
  });

  routes.post('/exports', requireOwner(), requireRecent, async (c) => {
    const user = currentUser(c);
    const body = await readJson(c, CreateExportBody);
    const job = await deps.jobs.create({
      kind: 'export',
      requestedBy: { id: user.id, email: user.email },
      idempotencyKey: body.idempotencyKey,
      includeSecrets: body.includeSecrets,
    });
    await deps.audit.record({
      action: 'backup.export.created',
      actorUserId: user.id,
      jobId: job.id,
      metadata: { includeSecrets: body.includeSecrets },
    });
    return c.json({ job: publicJob(job) }, 201);
  });

  routes.post('/imports', requireOwner(), requireRecent, async (c) => {
    const user = currentUser(c);
    const body = await readJson(c, CreateImportBody);
    const job = await deps.jobs.create({
      kind: 'import',
      requestedBy: { id: user.id, email: user.email },
      idempotencyKey: body.idempotencyKey,
      includeSecrets: false,
    });
    await deps.audit.record({ action: 'backup.import.created', actorUserId: user.id, jobId: job.id });
    return c.json({ job: publicJob(job) }, 201);
  });

  routes.post('/imports/:id/upload', requireOwner(), requireRecent, async (c) => {
    const id = pathParam(c, 'id');
    const { sizeBytes } = await readJson(c, UploadInitBody);
    const job = await deps.jobs.get(id);
    if (!job || job.kind !== 'import') return c.json({ error: 'gone' }, 404);
    const existing = await deps.multipart.getForJob(id);
    if (existing?.status === 'open') {
      return c.json({ artifactId: existing.artifactId, uploadId: existing.uploadId, partSize: existing.partSize, totalParts: existing.totalParts });
    }
    const artifactId = randomUUID();
    const objectKey = `db-exports/v1/${artifactId}`;
    const upload = await deps.artifacts.createUpload({ key: objectKey, contentType: 'application/octet-stream', totalBytes: sizeBytes });
    await deps.artifactRepository.create({
      id: artifactId,
      jobId: id,
      objectKey,
      contentType: 'application/octet-stream',
      sizeBytes,
      checksum: null,
      tokenHash: null,
      keyEnvelope: null,
      expiresAt: clock() + 7 * 24 * 60 * 60 * 1000,
      createdAt: clock(),
    });
    await deps.multipart.create({
      id: randomUUID(),
      jobId: id,
      artifactId,
      uploadId: upload.uploadId,
      partSize: upload.partSize,
      totalParts: upload.totalParts,
      now: clock(),
    });
    const current = await deps.jobs.get(id);
    if (!current) return c.json({ error: 'gone' }, 404);
    if (current.status === 'awaiting_passphrase') {
      await deps.jobs.transition(id, current.version, { status: 'awaiting_upload', artifactId });
    }
    await deps.audit.record({ action: 'backup.import.upload_created', actorUserId: currentUser(c).id, jobId: id, artifactId, metadata: { sizeBytes } });
    return c.json({ artifactId, uploadId: upload.uploadId, partSize: upload.partSize, totalParts: upload.totalParts }, 201);
  });

  routes.get('/imports/:id/parts/:number/url', requireOwner(), requireRecent, async (c) => {
    const id = pathParam(c, 'id');
    const number = Number(pathParam(c, 'number'));
    const upload = await deps.multipart.getForJob(id);
    if (!upload || upload.status !== 'open' || !Number.isSafeInteger(number) || number < 1 || number > upload.totalParts) {
      return c.json({ error: 'precondition_failed', operation: 'invalid_part' }, 409);
    }
    const checksum = c.req.query('checksum');
    const signed = await deps.artifacts.signPart({
      key: (await deps.artifactRepository.get(upload.artifactId))?.objectKey ?? '',
      uploadId: upload.uploadId,
      partNumber: number,
      ...(checksum ? { checksumSha256: checksum } : {}),
    });
    return c.json(signed);
  });

  routes.post('/imports/:id/parts/:number', requireOwner(), requireRecent, async (c) => {
    const id = pathParam(c, 'id');
    const number = Number(pathParam(c, 'number'));
    const body = await readJson(c, UploadPartBody);
    const upload = await deps.multipart.getForJob(id);
    if (!upload || upload.status !== 'open' || !Number.isSafeInteger(number) || number < 1 || number > upload.totalParts) {
      return c.json({ error: 'precondition_failed', operation: 'invalid_part' }, 409);
    }
    await deps.multipart.addPart({
      multipartId: upload.id,
      partNumber: number,
      etag: body.etag,
      checksum: body.checksum ?? null,
      sizeBytes: body.sizeBytes,
      uploadedAt: clock(),
    });
    return c.json({ ok: true });
  });

  routes.post('/imports/:id/complete', requireOwner(), requireRecent, async (c) => {
    const id = pathParam(c, 'id');
    const upload = await deps.multipart.getForJob(id);
    if (!upload) return c.json({ error: 'precondition_failed', operation: 'upload_not_open' }, 409);
    if (upload.status === 'completed') {
      const completedJob = await deps.jobs.get(id);
      return completedJob ? c.json({ job: publicJob(completedJob) }) : c.json({ error: 'gone' }, 404);
    }
    if (upload.status !== 'open') return c.json({ error: 'precondition_failed', operation: 'upload_not_open' }, 409);
    const artifact = await deps.artifactRepository.get(upload.artifactId);
    if (!artifact) return c.json({ error: 'gone' }, 404);
    const local = await deps.multipart.listParts(upload.id);
    let remote;
    try {
      remote = await deps.artifacts.listParts({ key: artifact.objectKey, uploadId: upload.uploadId });
    } catch (error) {
      if (error instanceof Error && /lost/i.test(error.message)) {
        await deps.multipart.markStatus({ multipartId: upload.id, status: 'lost', now: clock() });
        return c.json({ error: 'precondition_failed', operation: 'upload_lost' }, 409);
      }
      throw error;
    }
    if (local.length !== upload.totalParts || remote.length !== upload.totalParts) {
      return c.json({ error: 'precondition_failed', operation: 'parts_missing' }, 409);
    }
    for (let index = 0; index < upload.totalParts; index += 1) {
      const localPart = local[index];
      const remotePart = remote[index];
      if (localPart?.partNumber !== index + 1 || remotePart?.partNumber !== index + 1 || localPart?.etag !== remotePart?.etag) {
        return c.json({ error: 'precondition_failed', operation: 'parts_mismatch' }, 409);
      }
      if (index < upload.totalParts - 1 && localPart.sizeBytes < upload.partSize) {
        return c.json({ error: 'precondition_failed', operation: 'part_too_small' }, 409);
      }
    }
    if (local.reduce((total, part) => total + part.sizeBytes, 0) !== artifact.sizeBytes) {
      return c.json({ error: 'precondition_failed', operation: 'size_mismatch' }, 409);
    }
    await deps.artifacts.completeUpload({
      key: artifact.objectKey,
      uploadId: upload.uploadId,
      parts: local.map((part) => ({ partNumber: part.partNumber, etag: part.etag })),
    });
    await deps.multipart.markStatus({ multipartId: upload.id, status: 'completed', now: clock() });
    const job = await deps.jobs.get(id);
    if (!job) return c.json({ error: 'gone' }, 404);
    const updated = await deps.jobs.transition(id, job.version, { status: 'awaiting_passphrase', artifactId: artifact.id });
    await deps.audit.record({ action: 'backup.import.upload_completed', actorUserId: currentUser(c).id, jobId: id, artifactId: artifact.id });
    return c.json({ job: publicJob(updated) });
  });

  routes.get('/jobs', requireOwner(), async (c) => {
    const jobs = await deps.jobs.list();
    return c.json({ jobs: jobs.map(publicJob) });
  });

  routes.get('/jobs/:id', requireOwner(), async (c) => {
    const job = await deps.jobs.get(pathParam(c, 'id'));
    if (!job) return c.json({ error: 'gone' }, 404);
    return c.json({ job: publicJob(job) });
  });

  routes.post('/jobs/:id/run', requireOwner(), requireRecent, async (c) => {
    const user = currentUser(c);
    const id = pathParam(c, 'id');
    const { passphrase } = await readJson(c, RunBody);
    if (process.env.VERCEL && process.env.BACKUP_ALLOW_INLINE_WORKER !== '1') {
      return c.json({ error: 'not_implemented', feature: 'external-backup-worker' }, 501);
    }
    const job = await deps.jobs.get(id);
    if (!job) return c.json({ error: 'gone' }, 404);
    if (job.status === 'awaiting_passphrase') {
      await deps.jobs.transition(id, job.version, { status: 'queued', errorCode: null });
    }
    const queued = await deps.jobs.get(id);
    if (!queued || queued.status !== 'queued') return c.json({ error: 'precondition_failed', operation: 'job_not_queued' }, 409);
    const claimed = await deps.jobs.claim(id, `owner:${user.id}`, clock(), 30_000);
    if (!claimed) return c.json({ error: 'precondition_failed', operation: 'job_busy' }, 409);
    try {
      if (claimed.kind === 'export') {
        const result = await deps.runner.export({ job: claimed, passphrase });
        const checkpointed = await deps.jobs.checkpoint(id, claimed.leaseOwner!, claimed.fencingToken!, {
          archiveId: result.archiveId,
          artifactId: result.artifactId,
        }, clock());
        const completed = await deps.jobs.transition(id, checkpointed.version, { status: 'completed' }, claimed.leaseOwner!, claimed.fencingToken!);
        return c.json({ job: publicJob(completed) });
      }
      const result = await deps.runner.import({ job: claimed, passphrase });
      const checkpointed = await deps.jobs.checkpoint(id, claimed.leaseOwner!, claimed.fencingToken!, {
        stagingSchema: result.stage.schemaName,
        candidateSchema: result.candidateSchema,
      }, clock());
      const verified = await deps.jobs.transition(id, checkpointed.version, { status: 'verified' }, claimed.leaseOwner!, claimed.fencingToken!);
      return c.json({ job: publicJob(verified), stage: { schemaName: result.stage.schemaName, rowCounts: result.stage.rowCounts } });
    } catch (error) {
      const mapped = conflict(c, error);
      if (mapped) return mapped;
      const current = await deps.jobs.get(id);
      if (current?.status === 'running') {
        await deps.jobs.transition(id, current.version, { status: 'failed', errorCode: 'runner_failed' }, current.leaseOwner ?? undefined, current.fencingToken ?? undefined);
      }
      throw error;
    }
  });

  routes.post('/jobs/:id/retry', requireOwner(), requireRecent, async (c) => {
    const id = pathParam(c, 'id');
    const job = await deps.jobs.get(id);
    if (!job) return c.json({ error: 'gone' }, 404);
    if (job.status === 'failed') {
      const retried = await deps.jobs.retry(id, clock());
      return c.json({ job: publicJob(retried) });
    }
    if (job.status === 'dead_letter') {
      const retried = await deps.jobs.transition(id, job.version, { status: 'queued', errorCode: null });
      return c.json({ job: publicJob(retried) });
    }
    return c.json({ error: 'precondition_failed', operation: 'job_not_retryable' }, 409);
  });

  routes.post('/jobs/:id/promote', requireOwner(), requireRecent, async (c) => {
    const id = pathParam(c, 'id');
    const job = await deps.jobs.get(id);
    if (!job) return c.json({ error: 'gone' }, 404);
    if (job.status !== 'verified') return c.json({ error: 'precondition_failed', operation: 'job_not_verified' }, 409);
    await deps.audit.record({ action: 'backup.import.promotion_blocked', actorUserId: currentUser(c).id, jobId: id });
    return c.json({ error: 'not_implemented', feature: 'database-cutover' }, 501);
  });

  routes.onError((error, c) => conflict(c, error) ?? toResponse(error, String(c.get('requestId') ?? 'unknown')));
  return routes;
}
