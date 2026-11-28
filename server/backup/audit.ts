import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';

export interface BackupAuditEvent {
  action: string;
  actorUserId?: string | null;
  jobId?: string | null;
  artifactId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface BackupAuditSink {
  record(event: BackupAuditEvent): Promise<void>;
}

const SECRET_KEY = /token|secret|password|passphrase|authorization|wrapped|private|credential/i;

function sanitize(value: unknown, key?: string): unknown {
  if (key === 'includeSecrets') return value;
  if (key && SECRET_KEY.test(key)) return undefined;
  if (key === 'downloadUrl' || (key && /url/i.test(key) && typeof value === 'string' && /[?&]token=/i.test(value))) {
    return '[redacted]';
  }
  if (Array.isArray(value)) return value.map((entry) => sanitize(entry)).filter((entry) => entry !== undefined);
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [childKey, childValue] of Object.entries(value)) {
      const clean = sanitize(childValue, childKey);
      if (clean !== undefined) output[childKey] = clean;
    }
    return output;
  }
  return value;
}

export function sanitizeAuditMetadata(metadata: Record<string, unknown> = {}): Record<string, unknown> {
  return sanitize(metadata) as Record<string, unknown>;
}

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

export function createPgAuditSink(db: Pool | PoolClient | Queryable): BackupAuditSink {
  const query = db.query.bind(db) as Queryable['query'];
  return {
    async record(event) {
      await query(
        `INSERT INTO plaspool_control.audit
           (action, actor_user_id, job_id, artifact_id, metadata, created_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6)`,
        [
          event.action,
          event.actorUserId ?? null,
          event.jobId ?? null,
          event.artifactId ?? null,
          JSON.stringify(sanitizeAuditMetadata(event.metadata)),
          Date.now(),
        ],
      );
    },
  };
}
