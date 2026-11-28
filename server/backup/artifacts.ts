import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

export interface ArtifactRecord {
  id: string;
  jobId: string;
  objectKey: string;
  contentType: string;
  sizeBytes: number | null;
  checksum: string | null;
  tokenHash: string | null;
  keyEnvelope?: unknown | null;
  expiresAt: number;
  redeemedAt: number | null;
  createdAt: number;
}

export interface ArtifactRepository {
  create(input: Omit<ArtifactRecord, 'redeemedAt'>): Promise<ArtifactRecord>;
  get(id: string): Promise<ArtifactRecord | null>;
  listForJob(jobId: string): Promise<ArtifactRecord[]>;
  consumeToken(input: { jobId: string; artifactId: string; tokenHash: string; now: number }): Promise<boolean>;
}

export function createInMemoryArtifactRepository(): ArtifactRepository {
  const records = new Map<string, ArtifactRecord>();
  return {
    async create(input) {
      const record: ArtifactRecord = { ...input, redeemedAt: null };
      records.set(record.id, record);
      return { ...record };
    },
    async get(id) {
      const record = records.get(id);
      return record ? { ...record } : null;
    },
    async listForJob(jobId) {
      return Array.from(records.values()).filter((record) => record.jobId === jobId).map((record) => ({ ...record }));
    },
    async consumeToken({ jobId, artifactId, tokenHash, now }) {
      const record = records.get(artifactId);
      if (!record || record.jobId !== jobId || record.tokenHash !== tokenHash || record.expiresAt <= now || record.redeemedAt !== null) return false;
      record.redeemedAt = now;
      return true;
    },
  };
}

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

function rowToArtifact(row: Record<string, unknown>): ArtifactRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    objectKey: String(row.object_key),
    contentType: String(row.content_type),
    sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes),
    checksum: typeof row.checksum === 'string' ? row.checksum : null,
    tokenHash: typeof row.token_hash === 'string' ? row.token_hash : null,
    keyEnvelope: row.key_envelope ?? null,
    expiresAt: Number(row.expires_at),
    redeemedAt: row.redeemed_at === null || row.redeemed_at === undefined ? null : Number(row.redeemed_at),
    createdAt: Number(row.created_at),
  };
}

export function createPgArtifactRepository(db: Pool | PoolClient | Queryable): ArtifactRepository {
  const query = db.query.bind(db) as Queryable['query'];
  return {
    async create(input) {
      await query(
        `INSERT INTO plaspool_control.artifacts
           (id, job_id, object_key, content_type, size_bytes, checksum, token_hash, key_envelope, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [input.id, input.jobId, input.objectKey, input.contentType, input.sizeBytes, input.checksum, input.tokenHash, input.keyEnvelope ? JSON.stringify(input.keyEnvelope) : null, input.expiresAt, input.createdAt],
      );
      return { ...input, redeemedAt: null };
    },
    async get(id) {
      const result = await query<Record<string, unknown>>('SELECT * FROM plaspool_control.artifacts WHERE id=$1', [id]);
      return result.rows[0] ? rowToArtifact(result.rows[0]) : null;
    },
    async listForJob(jobId) {
      const result = await query<Record<string, unknown>>('SELECT * FROM plaspool_control.artifacts WHERE job_id=$1 ORDER BY created_at DESC', [jobId]);
      return result.rows.map(rowToArtifact);
    },
    async consumeToken({ jobId, artifactId, tokenHash, now }) {
      const result = await query(
        `UPDATE plaspool_control.artifacts SET redeemed_at=$4
          WHERE job_id=$1 AND id=$2 AND token_hash=$3 AND expires_at>$4 AND redeemed_at IS NULL
          RETURNING id`,
        [jobId, artifactId, tokenHash, now],
      );
      return result.rowCount === 1;
    },
  };
}
