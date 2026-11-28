import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '@noble/hashes/sha2.js';
import type { ArchiveSink } from './stream';
import type { BackupR2Store } from '../storage/backup-r2';

export interface FileMultipartSink extends ArchiveSink {
  close(): Promise<{ sizeBytes: number; checksum: string; uploadId: string }>;
  result(): { sizeBytes: number; checksum: string; uploadId: string } | null;
  abort(): Promise<void>;
}

export async function createFileMultipartSink(options: {
  store: BackupR2Store;
  key: string;
  contentType: string;
}): Promise<FileMultipartSink> {
  const directory = await mkdtemp(join(tmpdir(), 'plaspool-backup-'));
  const path = join(directory, 'archive.db');
  const handle = await open(path, 'w+');
  const hash = sha256.create();
  let closed = false;
  let uploadId: string | null = null;
  let completed: { sizeBytes: number; checksum: string; uploadId: string } | null = null;

  async function cleanup(): Promise<void> {
    await handle.close().catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }

  return {
    async write(bytes) {
      if (closed) throw new Error('Backup sink is closed');
      let offset = 0;
      while (offset < bytes.byteLength) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.byteLength - offset, null);
        if (bytesWritten <= 0) throw new Error('Backup sink write made no progress');
        offset += bytesWritten;
      }
      hash.update(bytes);
    },

    async close() {
      if (closed) throw new Error('Backup sink is closed');
      closed = true;
      await handle.close();
      let readHandle: Awaited<ReturnType<typeof open>> | null = null;
      try {
        const info = await stat(path);
        const upload = await options.store.createUpload({
          key: options.key,
          contentType: options.contentType,
          totalBytes: info.size,
        });
        uploadId = upload.uploadId;
        readHandle = await open(path, 'r');
        const parts: Array<{ partNumber: number; etag: string }> = [];
        let partNumber = 1;
        while (true) {
          const buffer = new Uint8Array(upload.partSize);
          const { bytesRead } = await readHandle.read(buffer, 0, buffer.byteLength, null);
          if (bytesRead === 0) break;
          const result = await options.store.uploadPart({
            key: options.key,
            uploadId: upload.uploadId,
            partNumber,
            data: buffer.subarray(0, bytesRead),
          });
          parts.push({ partNumber, etag: result.etag });
          partNumber += 1;
        }
        await options.store.completeUpload({ key: options.key, uploadId: upload.uploadId, parts });
        completed = {
          sizeBytes: info.size,
          checksum: Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, '0')).join(''),
          uploadId: upload.uploadId,
        };
        return completed;
      } catch (error) {
        if (uploadId) await options.store.abortUpload({ key: options.key, uploadId }).catch(() => undefined);
        throw error;
      } finally {
        await readHandle?.close().catch(() => undefined);
        await cleanup();
      }
    },

    result() {
      return completed;
    },

    async abort() {
      if (closed) return;
      closed = true;
      if (uploadId) await options.store.abortUpload({ key: options.key, uploadId }).catch(() => undefined);
      await cleanup();
    },
  };
}
