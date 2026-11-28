import { randomUUID, createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { appendFile, mkdtemp, open, rm } from 'node:fs/promises';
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
import { cloneStageToCandidate } from './candidate';
import { createPgSnapshotSource, exportPostgresSnapshot, type PostgresSnapshotSource } from './postgres-export';
import { createPgTableLoader, parsePostgresManifest, restorePostgresArchiveFiles } from './postgres-import';
import { mintDownloadToken } from './tokens';
import { createArchiveWriter, iterateArchive, type ArchiveSource } from './stream';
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

const MAX_IMPORT_ARCHIVE_BYTES = 1024 * 1024 * 1024;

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
  let closed = false;
  return {
    async read(length) {
      const buffer = new Uint8Array(length);
      const { bytesRead } = await handle.read(buffer, 0, length, null);
      return bytesRead === 0 ? null : buffer.subarray(0, bytesRead);
    },
    async close() {
      if (closed) return;
      closed = true;
      await handle.close();
    },
  };
}

async function spoolArchive(
  source: ArchiveSource,
  key: Uint8Array,
  archiveId: string,
  directory: string,
): Promise<{ manifest: ReturnType<typeof parsePostgresManifest>; tableFiles: Map<string, { path: string; sizeBytes: number }> }> {
  const tableFiles = new Map<string, { path: string; sizeBytes: number }>();
  const sizes = new Map<string, number>();
  let manifestData: Uint8Array | null = null;
  for await (const frame of iterateArchive(source, key)) {
    if (frame.type === 'manifest') {
      manifestData = frame.data;
      continue;
    }
    const match = /^table:(.+):(\d+)$/.exec(frame.type);
    if (!match) continue;
    const tableName = match[1];
    const safeName = tableName.replace(/[^a-zA-Z0-9_-]/g, '_');
    const path = join(directory, `table-${safeName}.copy`);
    await appendFile(path, frame.data);
    sizes.set(tableName, (sizes.get(tableName) ?? 0) + frame.data.byteLength);
  }
  if (!manifestData) throw new Error('Postgres archive manifest frame is missing');
  const manifest = parsePostgresManifest(manifestData, archiveId);
  for (const table of manifest.tables) {
    if (table.chunks === 0) {
      const path = join(directory, `table-${table.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.copy`);
      await appendFile(path, new Uint8Array());
      tableFiles.set(table.name, { path, sizeBytes: 0 });
    } else {
      const path = join(directory, `table-${table.name.replace(/[^a-zA-Z0-9_-]/g, '_')}.copy`);
      tableFiles.set(table.name, { path, sizeBytes: sizes.get(table.name) ?? 0 });
    }
  }
  for (const table of manifest.tables) {
    const file = tableFiles.get(table.name);
    if (!file) throw new Error(`Postgres archive data is missing for ${table.name}`);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file.path)) hash.update(chunk);
    if (hash.digest('hex') !== table.checksum) throw new Error(`Archive checksum mismatch for ${table.name}`);
  }
  return { manifest, tableFiles };
}

export function createPostgresBackupRunner(deps: PostgresBackupRunnerDeps): BackupRunner {
  const clock = deps.clock ?? Date.now;
  const openClient = deps.openClient ?? openDirectPg;
  return {
    async export({ job, passphrase }) {
      const artifactId = randomUUID();
      const objectKey = `db-exports/v1/${artifactId}`;
      const envelope = await createPassphraseEnvelope(passphrase, { archiveId: job.id });
      const payloadKey = await deriveArchiveKey(envelope.masterKey, job.id);
      const sink = await createFileMultipartSink({ store: deps.artifacts, key: objectKey, contentType: 'application/octet-stream' });
      await sink.write(encodeEnvelopeFilePrefix(encodePassphraseEnvelope(envelope.envelope)));
      const writer = await createArchiveWriter({ archiveId: job.id, key: payloadKey, sink });
      let client: Client | null = null;
      try {
        client = await openClient();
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
        await client?.end();
      }
    },

    async import({ job, passphrase }) {
      const artifact = job.artifactId ? await deps.artifactRepository.get(job.artifactId) : null;
      if (!artifact) throw new Error('Import artifact is missing');
      const head = await deps.artifacts.headObject(artifact.objectKey);
      if (!head || head.sizeBytes <= 0 || head.sizeBytes > MAX_IMPORT_ARCHIVE_BYTES) throw new Error('Import artifact size is invalid');
      const downloaded = await downloadToFile(await deps.artifacts.getObjectStream(artifact.objectKey));
      let client: Client | null = null;
      try {
        client = await openClient();
        const source = await fileSource(downloaded.path);
        const prefixed = await readEnvelopeFilePrefix(source);
        const envelope = decodePassphraseEnvelope(prefixed.envelope);
        const unwrapped = await unwrapPassphraseEnvelope(passphrase, envelope);
        const payloadKey = await deriveArchiveKey(unwrapped.masterKey, envelope.archiveId);
        const spooled = await spoolArchive(source, payloadKey, envelope.archiveId, downloaded.directory);
        const stage = await restorePostgresArchiveFiles({
          client,
          manifest: spooled.manifest,
          tableFiles: spooled.tableFiles,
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
        await client?.end();
        await rm(downloaded.directory, { recursive: true, force: true });
      }
    },

    async promote() {
      throw new Error('Database promotion is disabled until a durable cutover protocol is implemented');
    },
  };
}

export type { BackupDeps };
