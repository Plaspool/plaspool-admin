import type { Pool, PoolClient, QueryResult, QueryResultRow } from 'pg';
import type { Mailer } from '../mail/port';

export type DeliveryStatus = 'pending' | 'accepted' | 'delivered' | 'bounced' | 'failed';

export interface DeliveryRecord {
  id: string;
  jobId: string;
  artifactId: string;
  provider: string;
  providerMessageId: string | null;
  idempotencyKey: string;
  status: DeliveryStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DeliveryStore {
  createOrGet(input: { jobId: string; artifactId: string; idempotencyKey: string; now: number }): Promise<DeliveryRecord>;
  mark(input: { id: string; status: DeliveryStatus; providerMessageId?: string | null; lastError?: string | null; now: number }): Promise<DeliveryRecord>;
  get(idempotencyKey: string): Promise<DeliveryRecord | null>;
  markByProviderMessageId(input: { providerMessageId: string; status: DeliveryStatus; now: number }): Promise<DeliveryRecord | null>;
  recordWebhookEvent(eventId: string, now: number): Promise<boolean>;
}

export function createInMemoryDeliveryStore(): DeliveryStore {
  const records = new Map<string, DeliveryRecord>();
  const webhookEvents = new Set<string>();
  return {
    async createOrGet(input) {
      const existing = records.get(input.idempotencyKey);
      if (existing) return { ...existing };
      const record: DeliveryRecord = {
        id: crypto.randomUUID(),
        jobId: input.jobId,
        artifactId: input.artifactId,
        provider: 'resend',
        providerMessageId: null,
        idempotencyKey: input.idempotencyKey,
        status: 'pending',
        attempts: 0,
        lastError: null,
        createdAt: input.now,
        updatedAt: input.now,
      };
      records.set(record.idempotencyKey, record);
      return { ...record };
    },
    async mark(input) {
      const record = Array.from(records.values()).find((entry) => entry.id === input.id);
      if (!record) throw new Error('Delivery record not found');
      record.status = input.status;
      record.attempts += 1;
      if (input.providerMessageId !== undefined) record.providerMessageId = input.providerMessageId;
      if (input.lastError !== undefined) record.lastError = input.lastError;
      record.updatedAt = input.now;
      return { ...record };
    },
    async get(idempotencyKey) {
      const record = records.get(idempotencyKey);
      return record ? { ...record } : null;
    },
    async markByProviderMessageId(input) {
      const record = Array.from(records.values()).find((entry) => entry.providerMessageId === input.providerMessageId);
      if (!record || !['pending', 'accepted'].includes(record.status)) return null;
      record.status = input.status;
      record.updatedAt = input.now;
      return { ...record };
    },
    async recordWebhookEvent(eventId) {
      if (webhookEvents.has(eventId)) return false;
      webhookEvents.add(eventId);
      return true;
    },
  };
}

export async function deliverBackupEmail(options: {
  store: DeliveryStore;
  mailer: Mailer;
  jobId: string;
  artifactId: string;
  message: { to: string; subject: string; text: string; html: string };
  idempotencyKey: string;
  signal?: AbortSignal;
  clock?: () => number;
}): Promise<DeliveryRecord> {
  const clock = options.clock ?? Date.now;
  let record = await options.store.createOrGet({
    jobId: options.jobId,
    artifactId: options.artifactId,
    idempotencyKey: options.idempotencyKey,
    now: clock(),
  });
  if (record.status === 'accepted' || record.status === 'delivered') return record;
  if (!options.mailer.sendDetailed) throw new Error('Mail transport does not support tracked delivery');
  try {
    const receipt = await options.mailer.sendDetailed(options.message, {
      idempotencyKey: options.idempotencyKey,
      signal: options.signal,
    });
    return await options.store.mark({
      id: record.id,
      status: 'accepted',
      providerMessageId: receipt.providerMessageId,
      lastError: null,
      now: clock(),
    });
  } catch (error) {
    await options.store.mark({
      id: record.id,
      status: 'failed',
      lastError: 'mail_delivery_failed',
      now: clock(),
    });
    throw error;
  }
}

interface Queryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

function rowToDelivery(row: Record<string, unknown>): DeliveryRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    artifactId: String(row.artifact_id),
    provider: String(row.provider),
    providerMessageId: typeof row.provider_message_id === 'string' ? row.provider_message_id : null,
    idempotencyKey: String(row.idempotency_key),
    status: String(row.status) as DeliveryStatus,
    attempts: Number(row.attempts),
    lastError: typeof row.last_error === 'string' ? row.last_error : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export function createPgDeliveryStore(db: Pool | PoolClient | Queryable): DeliveryStore {
  const query = db.query.bind(db) as Queryable['query'];
  return {
    async createOrGet(input) {
      const id = crypto.randomUUID();
      await query(
        `INSERT INTO plaspool_control.deliveries
           (id, job_id, artifact_id, provider, idempotency_key, status, attempts, created_at, updated_at)
         VALUES ($1,$2,$3,'resend',$4,'pending',0,$5,$5)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [id, input.jobId, input.artifactId, input.idempotencyKey, input.now],
      );
      const result = await query<Record<string, unknown>>(
        'SELECT * FROM plaspool_control.deliveries WHERE idempotency_key = $1',
        [input.idempotencyKey],
      );
      if (!result.rows[0]) throw new Error('Delivery record lookup failed');
      return rowToDelivery(result.rows[0]);
    },
    async mark(input) {
      const result = await query<Record<string, unknown>>(
        `UPDATE plaspool_control.deliveries
            SET status=$2, provider_message_id=COALESCE($3,provider_message_id),
                last_error=$4, attempts=attempts+1, updated_at=$5
          WHERE id=$1 RETURNING *`,
        [input.id, input.status, input.providerMessageId ?? null, input.lastError ?? null, input.now],
      );
      if (!result.rows[0]) throw new Error('Delivery record not found');
      return rowToDelivery(result.rows[0]);
    },
    async get(idempotencyKey) {
      const result = await query<Record<string, unknown>>(
        'SELECT * FROM plaspool_control.deliveries WHERE idempotency_key = $1',
        [idempotencyKey],
      );
      return result.rows[0] ? rowToDelivery(result.rows[0]) : null;
    },
    async markByProviderMessageId(input) {
      const result = await query<Record<string, unknown>>(
        `UPDATE plaspool_control.deliveries
            SET status=$2, updated_at=$3
          WHERE provider_message_id=$1 AND status IN ('pending','accepted') RETURNING *`,
        [input.providerMessageId, input.status, input.now],
      );
      return result.rows[0] ? rowToDelivery(result.rows[0]) : null;
    },
    async recordWebhookEvent(eventId, now) {
      const result = await query(
        `INSERT INTO plaspool_control.resend_webhook_events (id,received_at) VALUES ($1,$2)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [eventId, now],
      );
      return result.rowCount === 1;
    },
  };
}
