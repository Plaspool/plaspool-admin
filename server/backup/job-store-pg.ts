import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import {
  canTransition,
  JobConflictError,
  type BackupJob,
  type BackupJobCheckpoint,
  type BackupJobKind,
  type BackupJobPatch,
  type BackupJobStatus,
  type BackupJobStore,
  type CreateBackupJobInput,
} from './jobs';

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<QueryResult<T>>;
}

const KINDS: readonly BackupJobKind[] = ['export', 'import'];
const STATUSES: readonly BackupJobStatus[] = [
  'awaiting_passphrase',
  'queued',
  'running',
  'awaiting_upload',
  'verifying',
  'verified',
  'completed',
  'failed',
  'dead_letter',
  'cancelled',
];

function stringValue(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Backup job row has invalid ${field}`);
  return value;
}

function nullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function numberValue(value: unknown, field: string): number {
  const number = typeof value === 'bigint' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(number)) throw new Error(`Backup job row has invalid ${field}`);
  return number;
}

function checkpointValue(value: unknown): BackupJobCheckpoint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Backup job checkpoint is invalid');
    return parsed as BackupJobCheckpoint;
  }
  if (typeof value !== 'object' || Array.isArray(value)) throw new Error('Backup job checkpoint is invalid');
  return value as BackupJobCheckpoint;
}

export function rowToJob(row: Record<string, unknown>): BackupJob {
  const kind = stringValue(row.kind, 'kind');
  const status = stringValue(row.status, 'status');
  if (!KINDS.includes(kind as BackupJobKind)) throw new Error('Backup job row has invalid kind');
  if (!STATUSES.includes(status as BackupJobStatus)) throw new Error('Backup job row has invalid status');
  const requestedBy = stringValue(row.requested_by, 'requested_by');
  const requestedEmail = stringValue(row.requested_email, 'requested_email');
  return {
    id: stringValue(row.id, 'id'),
    kind: kind as BackupJobKind,
    status: status as BackupJobStatus,
    requestedBy: { id: requestedBy, email: requestedEmail },
    requestedEmail,
    includeSecrets: row.include_secrets === true,
    idempotencyKey: stringValue(row.idempotency_key, 'idempotency_key'),
    version: numberValue(row.version, 'version'),
    attempts: numberValue(row.attempts, 'attempts'),
    leaseOwner: nullableString(row.lease_owner),
    leaseExpiresAt: row.lease_expires_at === null || row.lease_expires_at === undefined
      ? null
      : numberValue(row.lease_expires_at, 'lease_expires_at'),
    fencingToken: nullableString(row.fencing_token),
    checkpoint: checkpointValue(row.checkpoint),
    archiveId: nullableString(row.archive_id),
    artifactId: nullableString(row.artifactId ?? row.artifact_id),
    stagingSchema: nullableString(row.staging_schema),
    candidateSchema: nullableString(row.candidate_schema),
    errorCode: nullableString(row.error_code),
    createdAt: numberValue(row.created_at, 'created_at'),
    updatedAt: numberValue(row.updated_at, 'updated_at'),
  };
}

function assertLease(job: BackupJob, owner: string, fencingToken: string, now: number): void {
  if (job.status !== 'running') throw new JobConflictError('invalid_state');
  if (job.leaseOwner !== owner || job.fencingToken !== fencingToken) throw new JobConflictError('stale_worker');
  if (job.leaseExpiresAt === null || job.leaseExpiresAt <= now) throw new JobConflictError('lease_expired');
}

export function createPgJobStore(
  db: Pool | PoolClient | Queryable,
  options: { maxAttempts?: number; clock?: () => number } = {},
): BackupJobStore {
  const query = db.query.bind(db) as Queryable['query'];
  const clock = options.clock ?? Date.now;
  const maxAttempts = options.maxAttempts ?? 5;

  async function create(input: CreateBackupJobInput): Promise<BackupJob> {
    const now = clock();
    const id = crypto.randomUUID();
    const inserted = await query<Record<string, unknown>>(
      `INSERT INTO plaspool_control.backup_jobs
         (id, kind, status, requested_by, requested_email, include_secrets,
          idempotency_key, version, attempts, created_at, updated_at)
       VALUES ($1, $2, 'awaiting_passphrase', $3, $4, $5, $6, 1, 0, $7, $7)
       ON CONFLICT (kind, requested_by, idempotency_key) DO NOTHING
       RETURNING *`,
      [id, input.kind, input.requestedBy.id, input.requestedBy.email, input.includeSecrets, input.idempotencyKey, now],
    );
    if (inserted.rows[0]) return rowToJob(inserted.rows[0]);
    const existing = await query<Record<string, unknown>>(
      `SELECT * FROM plaspool_control.backup_jobs
        WHERE kind = $1 AND requested_by = $2 AND idempotency_key = $3`,
      [input.kind, input.requestedBy.id, input.idempotencyKey],
    );
    if (!existing.rows[0]) throw new Error('Backup job idempotency lookup failed');
    return rowToJob(existing.rows[0]);
  }

  async function get(id: string): Promise<BackupJob | null> {
    const result = await query<Record<string, unknown>>(
      'SELECT * FROM plaspool_control.backup_jobs WHERE id = $1',
      [id],
    );
    return result.rows[0] ? rowToJob(result.rows[0]) : null;
  }

  async function list(): Promise<BackupJob[]> {
    const result = await query<Record<string, unknown>>(
      'SELECT * FROM plaspool_control.backup_jobs ORDER BY created_at DESC',
    );
    return result.rows.map(rowToJob);
  }

  async function claim(id: string, owner: string, now: number, leaseMs: number): Promise<BackupJob | null> {
    const fencingToken = crypto.randomUUID();
    const result = await query<Record<string, unknown>>(
      `UPDATE plaspool_control.backup_jobs
          SET status = 'running', attempts = attempts + 1, lease_owner = $2,
              lease_expires_at = $3, fencing_token = $4, version = version + 1,
              updated_at = $5
        WHERE id = $1 AND (status = 'queued' OR (status = 'running' AND lease_expires_at <= $5))
        RETURNING *`,
      [id, owner, now + leaseMs, fencingToken, now],
    );
    return result.rows[0] ? rowToJob(result.rows[0]) : null;
  }

  async function checkpoint(
    id: string,
    owner: string,
    fencingToken: string,
    nextCheckpoint: BackupJobCheckpoint,
    now: number,
  ): Promise<BackupJob> {
    const result = await query<Record<string, unknown>>(
      `UPDATE plaspool_control.backup_jobs
          SET checkpoint = COALESCE(checkpoint, '{}'::jsonb) || $4::jsonb,
              archive_id = COALESCE($4->>'archiveId', archive_id),
              artifact_id = COALESCE($4->>'artifactId', artifact_id),
              staging_schema = COALESCE($4->>'stagingSchema', staging_schema),
              candidate_schema = COALESCE($4->>'candidateSchema', candidate_schema),
              version = version + 1, updated_at = $5
        WHERE id = $1 AND status = 'running' AND lease_owner = $2
          AND fencing_token = $3 AND lease_expires_at > $5
        RETURNING *`,
      [id, owner, fencingToken, JSON.stringify(nextCheckpoint), now],
    );
    if (result.rows[0]) return rowToJob(result.rows[0]);
    const current = await get(id);
    if (!current) throw new JobConflictError('invalid_state');
    if (current.status !== 'running') throw new JobConflictError('invalid_state');
    if (current.leaseOwner !== owner || current.fencingToken !== fencingToken) throw new JobConflictError('stale_worker');
    throw new JobConflictError('lease_expired');
  }

  async function heartbeat(
    id: string,
    owner: string,
    fencingToken: string,
    now: number,
    leaseMs: number,
  ): Promise<BackupJob> {
    const result = await query<Record<string, unknown>>(
      `UPDATE plaspool_control.backup_jobs
          SET lease_expires_at = $5, updated_at = $4
        WHERE id = $1 AND status = 'running' AND lease_owner = $2
          AND fencing_token = $3 AND lease_expires_at > $4
        RETURNING *`,
      [id, owner, fencingToken, now, now + leaseMs],
    );
    if (result.rows[0]) return rowToJob(result.rows[0]);
    const current = await get(id);
    if (!current) throw new JobConflictError('invalid_state');
    if (current.status !== 'running') throw new JobConflictError('invalid_state');
    if (current.leaseOwner !== owner || current.fencingToken !== fencingToken) throw new JobConflictError('stale_worker');
    throw new JobConflictError('lease_expired');
  }

  async function transition(
    id: string,
    expectedVersion: number,
    patch: BackupJobPatch,
    owner?: string,
    fencingToken?: string,
  ): Promise<BackupJob> {
    const current = await get(id);
    if (!current) throw new JobConflictError('invalid_state');
    if (current.version !== expectedVersion) throw new JobConflictError('version_mismatch');
    const now = clock();
    if (current.status === 'running') {
      if (!owner || !fencingToken) throw new JobConflictError('stale_worker');
      assertLease(current, owner, fencingToken, now);
    }
    if (!patch.status || patch.status === current.status || patch.status === 'running' || !canTransition(current.status, patch.status)) {
      throw new JobConflictError('invalid_state');
    }

    const sets: string[] = ["status = $3", "version = version + 1", "updated_at = $4"];
    const values: unknown[] = [id, expectedVersion, patch.status, now];
    let index = 5;
    const add = (column: string, value: unknown): void => {
      sets.push(`${column} = $${index}`);
      values.push(value);
      index += 1;
    };
    if (patch.checkpoint !== undefined) add('checkpoint', patch.checkpoint ? JSON.stringify(patch.checkpoint) : null);
    if (patch.archiveId !== undefined) add('archive_id', patch.archiveId);
    if (patch.artifactId !== undefined) add('artifact_id', patch.artifactId);
    if (patch.stagingSchema !== undefined) add('staging_schema', patch.stagingSchema);
    if (patch.candidateSchema !== undefined) add('candidate_schema', patch.candidateSchema);
    if (patch.errorCode !== undefined) add('error_code', patch.errorCode);
    sets.push('lease_owner = NULL', 'lease_expires_at = NULL', 'fencing_token = NULL');
    const result = await query<Record<string, unknown>>(
      `UPDATE plaspool_control.backup_jobs SET ${sets.join(', ')}
        WHERE id = $1 AND version = $2 RETURNING *`,
      values,
    );
    if (!result.rows[0]) throw new JobConflictError('version_mismatch');
    return rowToJob(result.rows[0]);
  }

  async function retry(id: string, now: number): Promise<BackupJob> {
    const result = await query<Record<string, unknown>>(
      `UPDATE plaspool_control.backup_jobs
          SET status = 'queued', error_code = NULL, version = version + 1, updated_at = $2
        WHERE id = $1 AND status = 'failed' AND attempts < $3
        RETURNING *`,
      [id, now, maxAttempts],
    );
    if (result.rows[0]) return rowToJob(result.rows[0]);
    const current = await get(id);
    if (!current || current.status !== 'failed') throw new JobConflictError('invalid_state');
    throw new JobConflictError('attempt_ceiling');
  }

  async function deadLetter(id: string, expectedVersion: number): Promise<BackupJob> {
    const result = await query<Record<string, unknown>>(
      `UPDATE plaspool_control.backup_jobs
          SET status = 'dead_letter', version = version + 1, updated_at = $3
        WHERE id = $1 AND version = $2 AND status = 'failed'
        RETURNING *`,
      [id, expectedVersion, clock()],
    );
    if (!result.rows[0]) throw new JobConflictError('version_mismatch');
    return rowToJob(result.rows[0]);
  }

  return { create, get, list, claim, checkpoint, heartbeat, transition, retry, deadLetter };
}
