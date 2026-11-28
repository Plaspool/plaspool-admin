import { Client } from 'pg';
import { getEnv } from '../env';

export interface DirectPgConfig {
  connectionString: string;
  applicationName: string;
  connectTimeoutMs: number;
  queryTimeoutMs: number;
}

export function assertPostgresOperation(): void {
  if ((process.env.DB_BACKEND ?? 'postgres') !== 'postgres') {
    throw new Error('Invalid database operation: DB_BACKEND=mongo cannot run Postgres operational tools');
  }
}

export function directPgConfigFromEnv(): DirectPgConfig {
  assertPostgresOperation();
  const connectionString = getEnv().DATABASE_URL_DIRECT.trim();
  if (connectionString.length === 0) {
    throw new Error('Invalid direct Postgres configuration: DATABASE_URL_DIRECT is required');
  }
  const queryTimeoutMs = Number(getEnv().BACKUP_QUERY_TIMEOUT_MS);
  if (!Number.isSafeInteger(queryTimeoutMs) || queryTimeoutMs <= 0) {
    throw new Error('Invalid direct Postgres configuration: BACKUP_QUERY_TIMEOUT_MS must be a positive integer');
  }
  return {
    connectionString,
    applicationName: 'plaspool-backup-worker',
    connectTimeoutMs: 10_000,
    queryTimeoutMs,
  };
}

export async function openDirectPg(config: DirectPgConfig = directPgConfigFromEnv()): Promise<Client> {
  const client = new Client({
    connectionString: config.connectionString,
    application_name: config.applicationName,
    connectionTimeoutMillis: config.connectTimeoutMs,
    query_timeout: config.queryTimeoutMs,
    statement_timeout: config.queryTimeoutMs,
    idle_in_transaction_session_timeout: config.queryTimeoutMs,
  });
  await client.connect();
  return client;
}

export async function withDirectPg<T>(
  fn: (client: Client) => Promise<T>,
  config: DirectPgConfig = directPgConfigFromEnv(),
): Promise<T> {
  const client = await openDirectPg(config);
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
