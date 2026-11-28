import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'pg';
import { getEnv } from '../env';
import { openDirectPg } from '../db/direct';
import { adminOrigin } from '../admin-url';
import type { Mailer } from '../mail/port';
import { defaultTemplate } from '../mail/defaults';
import { render } from '../mail/transactional';
import type { BackupR2Store } from '../storage/backup-r2';
import type { ArtifactRepository } from './artifacts';
import type { BackupAuditSink } from './audit';
import {
  createPassphraseEnvelope,
  decodePassphraseEnvelope,
  deriveArchiveKey,
  encodePassphraseEnvelope,
  unwrapPassphraseEnvelope,
} from './crypto';
import { deliverBackupEmail, type DeliveryStore } from './delivery';
import type { BackupDeps, BackupRunner } from './deps';
import { createFileMultipartSink } from './multipart-sink';
import { cloneStageToCandidate, promoteCandidate } from './candidate';
import { createPgSnapshotSource, exportPostgresSnapshot, type PostgresSnapshotSource } from './postgres-export';
import { createPgTableLoader, restorePostgresArchive } from './postgres-import';
import { mintDownloadToken } from './tokens';
import { createArchiveWriter, readArchive, type ArchiveSource } from './stream';
import { encodeEnvelopeFilePrefix, readEnvelopeFilePrefix } from './envelope-file';

export interface PostgresBackupRunnerDeps {
  artifacts: BackupR2Store;
  artifactRepository: ArtifactRepository;
  deliveries: DeliveryStore;
  mailer: Mailer;
  audit: BackupAuditSink;
  openClient?: () => Promise<Client>;
  snapshotSource?: (client: Client) => PostgresSnapshotSource;
  expectedTableCount?: number;
  clock?: () => number;
}

const SECRET_EXPORT_KEYS = [
  'SESSION_SECRET',
  'DATABASE_URL_DIRECT',
  'R2_BACKUP_BUCKET',
  'R2_BACKUP_ACCESS_KEY_ID',
  'R2_BACKUP_SECRET_ACCESS_KEY',
  'RESEND_API_KEY',
  'MAIL_FROM',
  'RESEND_WEBHOOK_SECRET',
] as const;

async function downloadToFile(stream: NodeJS.ReadableStream): Promise<{ path: string; directory: string }> {
  const directory = await mkdtemp(join(tmpdir(), 'plaspool-import-'));
  const path = join(directory, 'archive.db');
  await pipeline(stream, createWriteStream(path));
  return { path, directory };
}

async function fileSource(path: string): Promise<ArchiveSource & { close(): Promise<void> }> {
  const handle = await open(path, 'r');
  return {
    async read(length) {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await handle.read(buffer, 0, length, null);
      return bytesRead === 0 ? null : buffer.subarray(0, bytesRead);
    },
    async close() {
      await handle.close();
    },
  };
}

export function createPostgresBackupRunner(deps: PostgresBackupRunnerDeps): BackupRunner {
  const clock = deps.clock ?? Date.now;
  const openClient = deps.openClient ?? openDirectPg;
  return {
    async export({ job, passphrase }) {
      const artifactId = randomUUID();
      const objectKey = `db-exports/v1/${artifactId}`;
      const envelope = await createPassphraseEnvelope(passphrase);
      const payloadKey = await deriveArchiveKey(envelope.masterKey, job.id);
      const sink = await createFileMultipartSink({ store: deps.artifacts, key: objectKey, contentType: 'application/octet-stream' });
      await sink.write(encodeEnvelopeFilePrefix(encodePassphraseEnvelope(envelope.envelope)));
      const writer = await createArchiveWriter({ archiveId: job.id, key: payloadKey, sink });
      const client = await openClient();
      try {
        const source = deps.snapshotSource?.(client) ?? createPgSnapshotSource(client, 'public');
        await exportPostgresSnapshot({
          source,
          writer,
          archiveId: job.id,
          migrationsFolder: 'server/db/migrations',
          expectedTableCount: deps.expectedTableCount ?? 80,
          clock,
        });
        if (job.includeSecrets) {
          const env = getEnv();
          const secrets = Object.fromEntries(SECRET_EXPORT_KEYS.map((key) => [key, env[key]]).filter(([, value]) => value.length > 0));
          await writer.writeFrame('secretConfig', new TextEncoder().encode(JSON.stringify(secrets)));
        }
        await writer.close();
        const stored = sink.result();
        if (!stored) throw new Error('Backup artifact metadata is missing');
        const token = mintDownloadToken({ jobId: job.id, artifactId, action: 'download', expiresAt: clock() + 7 * 24 * 60 * 60 * 1000 });
        await deps.artifactRepository.create({
          id: artifactId,
          jobId: job.id,
          objectKey,
          contentType: 'application/octet-stream',
          sizeBytes: stored.sizeBytes,
          checksum: stored.checksum,
          tokenHash: token.tokenHash,
          keyEnvelope: encodePassphraseEnvelope(envelope.envelope),
          expiresAt: clock() + 7 * 24 * 60 * 60 * 1000,
          createdAt: clock(),
        });
        const downloadUrl = `${adminOrigin()}/api/admin/backup/download/${job.id}/${artifactId}?token=${encodeURIComponent(token.token)}`;
        const message = render(defaultTemplate('backup.export'), job.requestedEmail, {
          scalars: {
            download_url: downloadUrl,
            archive_id: job.id,
            expiry_days: '7',
            support_email: 'hello@plaspool.com',
          },
          blocks: {},
        });
        await deliverBackupEmail({
          store: deps.deliveries,
          mailer: deps.mailer,
          jobId: job.id,
          artifactId,
          message: { to: message.to, subject: message.subject, text: message.body, html: message.html },
          idempotencyKey: `backup:${job.id}:${artifactId}`,
        });
        await deps.audit.record({ action: 'backup.export.completed', actorUserId: job.requestedBy.id, jobId: job.id, artifactId, metadata: { sizeBytes: stored.sizeBytes, includeSecrets: job.includeSecrets } });
        return { archiveId: job.id, artifactId };
      } catch (error) {
        await writer.abort().catch(() => undefined);
        throw error;
      } finally {
        await client.end();
      }
    },

    async import({ job, passphrase }) {
      const artifacts = await deps.artifactRepository.listForJob(job.id);
      const artifact = artifacts[0];
      if (!artifact) throw new Error('Import artifact is missing');
      const downloaded = await downloadToFile(await deps.artifacts.getObjectStream(artifact.objectKey));
      const client = await openClient();
      try {
        const source = await fileSource(downloaded.path);
        const prefixed = await readEnvelopeFilePrefix(source);
        const envelope = decodePassphraseEnvelope(prefixed.envelope);
        const unwrapped = await unwrapPassphraseEnvelope(passphrase, envelope);
        const payloadKey = await deriveArchiveKey(unwrapped.masterKey, job.id);
        const archive = await readArchive(source, payloadKey);
        const stage = await restorePostgresArchive({
          client,
          archive,
          importId: job.id,
          migrationsFolder: 'server/db/migrations',
          loader: createPgTableLoader(client),
          expectedTableCount: deps.expectedTableCount ?? 80,
        });
        const candidate = await cloneStageToCandidate({
          client,
          stagingSchema: stage.schemaName,
          candidateSchema: `pl_can_${job.id.replace(/-/g, '')}`,
          migrationsFolder: 'server/db/migrations',
          expectedTableCount: deps.expectedTableCount ?? 80,
        });
        await deps.audit.record({ action: 'backup.import.verified', actorUserId: job.requestedBy.id, jobId: job.id, metadata: { stagingSchema: stage.schemaName, candidateSchema: candidate.candidateSchema } });
        return { stage, candidateSchema: candidate.candidateSchema };
      } finally {
        await client.end();
        await rm(downloaded.directory, { recursive: true, force: true });
      }
    },

    async promote({ job }) {
      if (!job.candidateSchema) throw new Error('Import candidate schema is missing');
      const client = await openClient();
      try {
        const authority = await client.query<{ generation: string; version: number | string }>(
          'SELECT generation, version FROM plaspool_control.authority WHERE id=1',
        );
        const current = authority.rows[0];
        if (!current) throw new Error('Authority record is missing');
        const newGeneration = `gen_${clock()}`;
        const result = await promoteCandidate({
          client,
          candidateSchema: job.candidateSchema,
          expectedGeneration: current.generation,
          expectedAuthorityVersion: Number(current.version),
          newGeneration,
          archiveHash: job.archiveId ?? job.id,
          importId: job.id,
          now: clock(),
        });
        await deps.audit.record({ action: 'backup.import.promoted', actorUserId: job.requestedBy.id, jobId: job.id, metadata: result });
        return { generation: result.generation, authorityVersion: result.authorityVersion };
      } finally {
        await client.end();
      }
    },
  };
}

export type { BackupDeps };
