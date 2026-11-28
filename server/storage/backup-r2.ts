import {
  S3Client,
  CreateMultipartUploadCommand,
  UploadPartCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  ListPartsCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'node:stream';
import { getEnv } from '../env';

const DEFAULT_PART_SIZE = 5 * 1024 * 1024;
const MAX_PARTS = 10_000;
const PRESIGN_TTL_SECONDS = 300;

type SignUrl = (
  client: S3Client,
  command: unknown,
  options: { expiresIn: number; signableHeaders?: Set<string> },
) => Promise<string>;

export interface BackupR2Store {
  createUpload(input: { key: string; contentType: string; totalBytes: number }): Promise<{ uploadId: string; partSize: number; totalParts: number }>;
  signPart(input: { key: string; uploadId: string; partNumber: number; checksumSha256?: string }): Promise<{ url: string; headers: Record<string, string>; expiresIn: number }>;
  uploadPart(input: { key: string; uploadId: string; partNumber: number; data: Uint8Array }): Promise<{ etag: string }>;
  completeUpload(input: { key: string; uploadId: string; parts: Array<{ partNumber: number; etag: string }> }): Promise<void>;
  abortUpload(input: { key: string; uploadId: string }): Promise<void>;
  listParts(input: { key: string; uploadId: string }): Promise<Array<{ partNumber: number; etag: string; sizeBytes: number }>>;
  headObject(key: string): Promise<{ sizeBytes: number } | null>;
  getObjectStream(key: string): Promise<Readable>;
}

export interface BackupR2Config {
  client: S3Client;
  bucket: string;
  signUrl?: SignUrl;
}

function assertKey(key: string): void {
  if (!/^db-exports\/v1\/[a-zA-Z0-9_-]+$/.test(key)) throw new Error('Backup artifact key is invalid');
}

function isLostUpload(error: unknown): boolean {
  const value = error as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return value?.name === 'NoSuchUpload' || value?.Code === 'NoSuchUpload' || value?.$metadata?.httpStatusCode === 404;
}

export function createBackupR2Store(config: BackupR2Config): BackupR2Store {
  const signUrl: SignUrl = config.signUrl ?? ((client, command, options) =>
    getSignedUrl(
      client,
      command as Parameters<typeof getSignedUrl>[1],
      options as Parameters<typeof getSignedUrl>[2],
    ));
  return {
    async createUpload({ key, contentType, totalBytes }) {
      assertKey(key);
      if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) throw new Error('Backup artifact size is invalid');
      const totalParts = Math.ceil(totalBytes / DEFAULT_PART_SIZE);
      if (totalParts > MAX_PARTS) throw new Error('Backup artifact exceeds the 10,000-part limit');
      const result = await config.client.send(new CreateMultipartUploadCommand({
        Bucket: config.bucket,
        Key: key,
        ContentType: contentType,
      }));
      if (!result.UploadId) throw new Error('Backup multipart upload did not return an upload ID');
      return { uploadId: result.UploadId, partSize: DEFAULT_PART_SIZE, totalParts };
    },

    async signPart({ key, uploadId, partNumber, checksumSha256 }) {
      assertKey(key);
      if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) throw new Error('Backup part number is invalid');
      const command = new UploadPartCommand({
        Bucket: config.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ...(checksumSha256 ? { ChecksumSHA256: checksumSha256 } : {}),
      });
      const headers: Record<string, string> = {};
      const signableHeaders = new Set<string>();
      if (checksumSha256) {
        headers['x-amz-checksum-sha256'] = checksumSha256;
        signableHeaders.add('x-amz-checksum-sha256');
      }
      const url = await signUrl(config.client, command, {
        expiresIn: PRESIGN_TTL_SECONDS,
        ...(signableHeaders.size > 0 ? { signableHeaders } : {}),
      });
      return { url, headers, expiresIn: PRESIGN_TTL_SECONDS };
    },

    async uploadPart({ key, uploadId, partNumber, data }) {
      assertKey(key);
      if (!Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > MAX_PARTS) throw new Error('Backup part number is invalid');
      const result = await config.client.send(new UploadPartCommand({
        Bucket: config.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: data,
      }));
      if (!result.ETag) throw new Error('Backup part upload did not return an ETag');
      return { etag: result.ETag };
    },

    async completeUpload({ key, uploadId, parts }) {
      assertKey(key);
      if (parts.length === 0 || parts.length > MAX_PARTS) throw new Error('Backup part list is invalid');
      const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
      for (let index = 0; index < sorted.length; index += 1) {
        if (sorted[index]?.partNumber !== index + 1 || !sorted[index]?.etag) throw new Error('Backup part list must be contiguous and include ETags');
      }
      await config.client.send(new CompleteMultipartUploadCommand({
        Bucket: config.bucket,
        Key: key,
        UploadId: uploadId,
        MultipartUpload: { Parts: sorted.map((part) => ({ PartNumber: part.partNumber, ETag: part.etag })) },
      }));
    },

    async abortUpload({ key, uploadId }) {
      assertKey(key);
      try {
        await config.client.send(new AbortMultipartUploadCommand({ Bucket: config.bucket, Key: key, UploadId: uploadId }));
      } catch (error) {
        if (!isLostUpload(error)) throw error;
      }
    },

    async listParts({ key, uploadId }) {
      assertKey(key);
      const parts: Array<{ partNumber: number; etag: string; sizeBytes: number }> = [];
      let marker: string | undefined;
      try {
        while (true) {
          const result = await config.client.send(new ListPartsCommand({
            Bucket: config.bucket,
            Key: key,
            UploadId: uploadId,
            ...(marker ? { PartNumberMarker: marker } : {}),
          }));
          for (const part of result.Parts ?? []) {
            parts.push({ partNumber: Number(part.PartNumber), etag: String(part.ETag), sizeBytes: Number(part.Size) });
          }
          if (!result.IsTruncated || !result.NextPartNumberMarker) break;
          marker = String(result.NextPartNumberMarker);
        }
        return parts.sort((a, b) => a.partNumber - b.partNumber);
      } catch (error) {
        if (isLostUpload(error)) throw new Error('Backup multipart upload is lost');
        throw error;
      }
    },

    async headObject(key) {
      assertKey(key);
      try {
        const result = await config.client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }));
        return { sizeBytes: Number(result.ContentLength ?? 0) };
      } catch (error) {
        if (isLostUpload(error) || (error as { name?: string })?.name === 'NotFound') return null;
        throw error;
      }
    },

    async getObjectStream(key) {
      assertKey(key);
      const result = await config.client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }));
      if (!result.Body) throw new Error('Backup artifact body is missing');
      return result.Body as Readable;
    },
  };
}

export class BackupR2NotConfiguredError extends Error {
  readonly missing: readonly string[];
  constructor(missing: readonly string[]) {
    super(`Backup R2 is not configured: ${missing.join(', ')}`);
    this.name = 'BackupR2NotConfiguredError';
    this.missing = missing;
  }
}

let defaultStore: BackupR2Store | null = null;

export function defaultBackupR2Store(): BackupR2Store {
  if (defaultStore) return defaultStore;
  const env = getEnv();
  const required = {
    R2_ACCOUNT_ID: env.R2_ACCOUNT_ID,
    R2_BACKUP_BUCKET: env.R2_BACKUP_BUCKET,
    R2_BACKUP_ACCESS_KEY_ID: env.R2_BACKUP_ACCESS_KEY_ID,
    R2_BACKUP_SECRET_ACCESS_KEY: env.R2_BACKUP_SECRET_ACCESS_KEY,
  };
  const missing = Object.entries(required).filter(([, value]) => value.length === 0).map(([name]) => name);
  if (missing.length > 0) throw new BackupR2NotConfiguredError(missing);
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    forcePathStyle: true,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    credentials: { accessKeyId: env.R2_BACKUP_ACCESS_KEY_ID, secretAccessKey: env.R2_BACKUP_SECRET_ACCESS_KEY },
  });
  defaultStore = createBackupR2Store({ client, bucket: env.R2_BACKUP_BUCKET });
  return defaultStore;
}

export function resetBackupR2ForTests(): void {
  defaultStore = null;
}
