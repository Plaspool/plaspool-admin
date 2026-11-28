import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import type { Client } from 'pg';
import { createPostgresBackupRunner } from './runner';
import { readArchive, type ArchiveSource } from './stream';
import { decodePassphraseEnvelope, deriveArchiveKey, unwrapPassphraseEnvelope } from './crypto';
import { readEnvelopeFilePrefix } from './envelope-file';
import { createInMemoryArtifactRepository } from './artifacts';
import { createInMemoryDeliveryStore } from './delivery';
import type { BackupAuditSink } from './audit';
import type { Mailer } from '../mail/port';
import type { PostgresSnapshotSource } from './postgres-export';
import type { PostgresSchemaInventory } from '../db/catalog';
import type { BackupR2Store } from '../storage/backup-r2';

const encoder = new TextEncoder();

class MemorySource implements ArchiveSource {
  offset = 0;
  constructor(private readonly bytes: Uint8Array) {}
  async read(length: number) {
    if (this.offset >= this.bytes.length) return null;
    const end = Math.min(this.offset + length, this.bytes.length);
    const out = this.bytes.slice(this.offset, end);
    this.offset = end;
    return out;
  }
}

function fakeSnapshot(): PostgresSnapshotSource {
  const inventory: PostgresSchemaInventory = {
    schemaName: 'public',
    tables: [{
      name: 'users', kind: 'r', rowSecurity: false, forceRowSecurity: false, primaryKey: ['id'],
      columns: [{ name: 'id', dataType: 'text', udtName: 'text', nullable: false, defaultValue: null, isGenerated: false, generationExpression: null, ordinal: 1 }],
    }],
    constraints: [], indexes: [], triggers: [], functions: [],
  };
  return {
    async begin() { return { snapshotId: 'snap-1', serverVersion: '18.3' }; },
    async discover() { return inventory; },
    async readSequences() { return []; },
    async streamTable(_table, onChunk) { await onChunk(encoder.encode('u1\n')); },
    async commit() {}, async rollback() {},
  };
}

function setup() {
  const artifactRepository = createInMemoryArtifactRepository();
  const deliveries = createInMemoryDeliveryStore();
  const sent: string[] = [];
  const mailer: Mailer = {
    async send(msg) { sent.push(msg.text); },
    async sendDetailed(msg) { sent.push(msg.text); return { providerMessageId: 'msg-1', status: 'accepted' }; },
  };
  const audit: BackupAuditSink = { async record() {} };
  const objects = new Map<string, Buffer>();
  const storage = {
    async createUpload() { return { uploadId: 'upload-1', partSize: 1024, totalParts: 1 }; },
    async uploadPart({ data }: { data: Uint8Array }) { objects.set('object', Buffer.concat([objects.get('object') ?? Buffer.alloc(0), Buffer.from(data)])); return { etag: 'etag-1' }; },
    async completeUpload() {},
    async abortUpload() {},
    async headObject() { return { sizeBytes: objects.get('object')?.length ?? 0 }; },
    async getObjectStream() { return Readable.from([objects.get('object') ?? Buffer.alloc(0)]); },
  } as unknown as BackupR2Store;
  const runner = createPostgresBackupRunner({
    artifacts: storage,
    artifactRepository,
    deliveries,
    mailer,
    audit,
    openClient: async () => ({ end: async () => undefined }) as Client,
    snapshotSource: () => fakeSnapshot(),
    expectedTableCount: 1,
    clock: () => 1_000,
  });
  return { runner, artifactRepository, sent, objects };
}

describe('Postgres backup runner', () => {
  it('exports a snapshot, stores the wrapped envelope, and sends the download email', async () => {
    const { runner, artifactRepository, sent } = setup();
    const result = await runner.export({
      job: {
        id: '11111111-1111-4111-8111-111111111111', kind: 'export', status: 'running',
        requestedBy: { id: 'owner-1', email: 'owner@test.local' }, requestedEmail: 'owner@test.local',
        includeSecrets: false, idempotencyKey: 'e1', version: 1, attempts: 1,
        leaseOwner: 'worker', leaseExpiresAt: 2_000, fencingToken: 'fence', checkpoint: null,
        archiveId: null, artifactId: null, stagingSchema: null, candidateSchema: null,
        errorCode: null, createdAt: 1, updatedAt: 1,
      },
      passphrase: 'correct horse battery staple',
    });

    expect(result.archiveId).toBe('11111111-1111-4111-8111-111111111111');
    const artifact = await artifactRepository.get(result.artifactId);
    expect(artifact?.keyEnvelope).toMatchObject({ version: 1, kdf: 'scrypt' });
    expect(artifact?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(sent.join('\n')).toContain('/api/admin/backup/download/');
    expect(sent.join('\n')).not.toContain('correct horse battery staple');
  });

  it('keeps the archive identity independent from a later import job ID', async () => {
    const { runner, objects } = setup();
    const exportJobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await runner.export({
      job: {
        id: exportJobId, kind: 'export', status: 'running',
        requestedBy: { id: 'owner-1', email: 'owner@test.local' }, requestedEmail: 'owner@test.local',
        includeSecrets: false, idempotencyKey: 'e2', version: 1, attempts: 1,
        leaseOwner: 'worker', leaseExpiresAt: 2_000, fencingToken: 'fence', checkpoint: null,
        archiveId: null, artifactId: null, stagingSchema: null, candidateSchema: null,
        errorCode: null, createdAt: 1, updatedAt: 1,
      },
      passphrase: 'correct horse battery staple',
    });
    const bytes = objects.get('object');
    if (!bytes) throw new Error('archive object missing');
    const source = new MemorySource(bytes);
    const { envelope: serialized } = await readEnvelopeFilePrefix(source);
    const envelope = decodePassphraseEnvelope(serialized);
    const unwrapped = await unwrapPassphraseEnvelope('correct horse battery staple', envelope);
    const key = await deriveArchiveKey(unwrapped.masterKey, envelope.archiveId);
    const decoded = await readArchive(source, key);

    expect(envelope.archiveId).toBe(exportJobId);
    expect(decoded.archiveId).toBe(exportJobId);
    expect(decoded.archiveId).not.toBe('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  });
});
