import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

export interface MultipartUploadRecord {
  id: string;
  jobId: string;
  artifactId: string;
  uploadId: string;
  partSize: number;
  totalParts: number;
  status: 'open' | 'completed' | 'aborted' | 'lost';
  createdAt: number;
  updatedAt: number;
}

export interface MultipartPartRecord {
  multipartId: string;
  partNumber: number;
  etag: string;
  checksum: string | null;
  sizeBytes: number;
  uploadedAt: number;
}

export interface MultipartRepository {
  create(input: Omit<MultipartUploadRecord, 'status' | 'createdAt' | 'updatedAt'> & { now: number }): Promise<MultipartUploadRecord>;
  getForJob(jobId: string): Promise<MultipartUploadRecord | null>;
  addPart(input: MultipartPartRecord): Promise<MultipartPartRecord>;
  listParts(multipartId: string): Promise<MultipartPartRecord[]>;
  markStatus(input: { multipartId: string; status: MultipartUploadRecord['status']; now: number }): Promise<void>;
}

export function createInMemoryMultipartRepository(): MultipartRepository {
  const uploads = new Map<string, MultipartUploadRecord>();
  const parts = new Map<string, MultipartPartRecord>();
  return {
    async create(input) {
      const record: MultipartUploadRecord = { ...input, status: 'open', createdAt: input.now, updatedAt: input.now };
      uploads.set(record.id, record);
      return { ...record };
    },
    async getForJob(jobId) {
      const record = Array.from(uploads.values()).filter((entry) => entry.jobId === jobId).sort((a, b) => b.createdAt - a.createdAt)[0];
      return record ? { ...record } : null;
    },
    async addPart(input) {
      const key = `${input.multipartId}:${input.partNumber}`;
      const record = { ...input };
      parts.set(key, record);
      return { ...record };
    },
    async listParts(multipartId) {
      return Array.from(parts.values()).filter((part) => part.multipartId === multipartId).sort((a, b) => a.partNumber - b.partNumber).map((part) => ({ ...part }));
    },
    async markStatus({ multipartId, status, now }) {
      const record = Array.from(uploads.values()).find((entry) => entry.id === multipartId);
      if (!record) throw new Error('Multipart upload not found');
      record.status = status;
      record.updatedAt = now;
    },
  };
}

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

function rowToUpload(row: Record<string, unknown>): MultipartUploadRecord {
  return {
    id: String(row.id), jobId: String(row.job_id), artifactId: String(row.artifact_id), uploadId: String(row.upload_id),
    partSize: Number(row.part_size), totalParts: Number(row.total_parts), status: String(row.status) as MultipartUploadRecord['status'],
    createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
  };
}

function rowToPart(row: Record<string, unknown>): MultipartPartRecord {
  return {
    multipartId: String(row.upload_id), partNumber: Number(row.part_number), etag: String(row.etag),
    checksum: typeof row.checksum === 'string' ? row.checksum : null, sizeBytes: Number(row.size_bytes), uploadedAt: Number(row.uploaded_at),
  };
}

export function createPgMultipartRepository(db: Pool | PoolClient | Queryable): MultipartRepository {
  const query = db.query.bind(db) as Queryable['query'];
  return {
    async create(input) {
      const record: MultipartUploadRecord = {
        id: input.id, jobId: input.jobId, artifactId: input.artifactId, uploadId: input.uploadId,
        partSize: input.partSize, totalParts: input.totalParts, status: 'open', createdAt: input.now, updatedAt: input.now,
      };
      await query(
        `INSERT INTO plaspool_control.multipart_uploads
           (id,job_id,artifact_id,upload_id,part_size,total_parts,status,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,'open',$7,$7)`,
        [record.id, record.jobId, record.artifactId, record.uploadId, record.partSize, record.totalParts, record.createdAt],
      );
      return record;
    },
    async getForJob(jobId) {
      const result = await query<Record<string, unknown>>(
        'SELECT * FROM plaspool_control.multipart_uploads WHERE job_id=$1 ORDER BY created_at DESC LIMIT 1',
        [jobId],
      );
      return result.rows[0] ? rowToUpload(result.rows[0]) : null;
    },
    async addPart(input) {
      await query(
        `INSERT INTO plaspool_control.multipart_parts (upload_id,part_number,etag,checksum,size_bytes,uploaded_at)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (upload_id,part_number) DO UPDATE SET etag=EXCLUDED.etag, checksum=EXCLUDED.checksum, size_bytes=EXCLUDED.size_bytes, uploaded_at=EXCLUDED.uploaded_at`,
        [input.multipartId, input.partNumber, input.etag, input.checksum, input.sizeBytes, input.uploadedAt],
      );
      return input;
    },
    async listParts(multipartId) {
      const result = await query<Record<string, unknown>>('SELECT * FROM plaspool_control.multipart_parts WHERE upload_id=$1 ORDER BY part_number', [multipartId]);
      return result.rows.map(rowToPart);
    },
    async markStatus({ multipartId, status, now }) {
      await query('UPDATE plaspool_control.multipart_uploads SET status=$2, updated_at=$3 WHERE id=$1', [multipartId, status, now]);
    },
  };
}
