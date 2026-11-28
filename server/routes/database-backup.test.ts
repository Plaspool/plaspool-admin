import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { createDatabaseBackupRoutes } from './database-backup';
import { createInMemoryJobStore } from '../backup/jobs';
import { createInMemoryArtifactRepository } from '../backup/artifacts';
import { createInMemoryDeliveryStore } from '../backup/delivery';
import { createInMemoryMultipartRepository } from '../backup/multipart';
import { createInMemoryReauthStore } from '../backup/reauth';
import type { BackupAuditSink } from '../backup/audit';
import type { BackupRunner } from '../backup/deps';
import type { Mailer } from '../mail/port';
import type { AppEnv } from '../app-env';
import type { AuthUser } from '../../shared/types';

const owner: AuthUser = { id: 'owner-1', email: 'owner@test.local', displayName: 'Owner', role: 'owner' };
const developer: AuthUser = { ...owner, id: 'dev-1', role: 'developer' };

function setup(actor: AuthUser | null = owner) {
  const sent: Array<{ to: string; text: string }> = [];
  const mailer: Mailer = {
    async send(msg) { sent.push({ to: msg.to, text: msg.text }); },
  };
  const runner: BackupRunner = {
    async export() { return { archiveId: 'archive-1', artifactId: 'artifact-1' }; },
    async import() { throw new Error('not used'); },
    async promote() { return { generation: 'gen-2', authorityVersion: 2 }; },
  };
  const audit: BackupAuditSink = { async record() {} };
  const jobs = createInMemoryJobStore();
  const artifacts = {
    async createUpload() { return { uploadId: 'upload-1', partSize: 5 * 1024 * 1024, totalParts: 2 }; },
    async signPart() { return { url: 'https://upload.test/part', headers: {}, expiresIn: 300 }; },
    async listParts() { return [{ partNumber: 1, etag: 'etag-1', sizeBytes: 5 * 1024 * 1024 }, { partNumber: 2, etag: 'etag-2', sizeBytes: 1024 * 1024 }]; },
    async uploadPart() { return { etag: 'etag-1' }; },
    async abortUpload() {},
    async headObject() { return { sizeBytes: 6 * 1024 * 1024 }; },
    async getObjectStream() { throw new Error('not used'); },
    async completeUpload() {},
  };
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => { c.set('user', actor); await next(); });
  app.route('/api/admin/backup', createDatabaseBackupRoutes({
    jobs,
    artifactRepository: createInMemoryArtifactRepository(),
    multipart: createInMemoryMultipartRepository(),
    deliveries: createInMemoryDeliveryStore(),
    artifacts,
    audit,
    reauth: createInMemoryReauthStore(),
    mailer,
    runner,
    clock: () => 1_000,
  }));
  return { app, jobs, sent };
}

async function verifyOwner(app: Hono<AppEnv>, sent: Array<{ to: string; text: string }>) {
  const challenge = await app.request('/api/admin/backup/reauth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  expect(challenge.status).toBe(202);
  const code = /\b(\d{6})\b/.exec(sent[0]?.text ?? '')?.[1];
  expect(code).toBeDefined();
  const verified = await app.request('/api/admin/backup/reauth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  expect(verified.status).toBe(200);
}

describe('database backup admin routes', () => {
  it('denies anonymous and developer access', async () => {
    const anonymous = setup(null);
    expect((await anonymous.app.request('/api/admin/backup/exports', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(401);
    const dev = setup(developer);
    expect((await dev.app.request('/api/admin/backup/exports', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status).toBe(403);
  });

  it('requires recent reauthentication before creating an export', async () => {
    const { app } = setup();
    const response = await app.request('/api/admin/backup/exports', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'e1', includeSecrets: false }),
    });
    expect(response.status).toBe(403);
  });

  it('creates an export job after reauthentication and never returns key material', async () => {
    const { app, jobs, sent } = setup();
    const challenge = await app.request('/api/admin/backup/reauth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(challenge.status).toBe(202);
    const code = /\b(\d{6})\b/.exec(sent[0]?.text ?? '')?.[1];
    expect(code).toBeDefined();
    const verified = await app.request('/api/admin/backup/reauth/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
    expect(verified.status).toBe(200);

    const response = await app.request('/api/admin/backup/exports', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'e1', includeSecrets: false }),
    });
    expect(response.status).toBe(201);
    const body = await response.json() as { job: { kind: string; status: string } };
    expect(body.job).toMatchObject({ kind: 'export', status: 'awaiting_passphrase' });
    expect(JSON.stringify(body)).not.toContain('wrappedMasterKey');
    expect((await jobs.list())[0]?.status).toBe('awaiting_passphrase');
  });

  it('creates and completes a multipart import upload', async () => {
    const { app, sent } = setup();
    await verifyOwner(app, sent);
    const created = await app.request('/api/admin/backup/imports', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idempotencyKey: 'i1' }),
    });
    const { job } = await created.json() as { job: { id: string } };
    const upload = await app.request(`/api/admin/backup/imports/${job.id}/upload`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sizeBytes: 6 * 1024 * 1024 }),
    });
    expect(upload.status).toBe(201);
    const uploadBody = await upload.json() as { totalParts: number };
    expect(uploadBody.totalParts).toBe(2);

    for (const [partNumber, etag, sizeBytes] of [[1, 'etag-1', 5 * 1024 * 1024], [2, 'etag-2', 1024 * 1024]] as const) {
      const signed = await app.request(`/api/admin/backup/imports/${job.id}/parts/${partNumber}/url`);
      expect(signed.status).toBe(200);
      const recorded = await app.request(`/api/admin/backup/imports/${job.id}/parts/${partNumber}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ etag, sizeBytes }),
      });
      expect(recorded.status).toBe(200);
    }
    const complete = await app.request(`/api/admin/backup/imports/${job.id}/complete`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(complete.status).toBe(200);
    expect((await complete.json() as { job: { status: string } }).job.status).toBe('awaiting_passphrase');
  });
});
