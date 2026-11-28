import { Client } from 'pg';
import { getEnv } from '../env';

export interface DirectPgConfig {
  connectionString: string;
  applicationName: string;
  connectTimeoutMs: number;
  queryTimeoutMs: number;
}

export function assertPostgresOperation(): void {
  const env = getEnv();
  if (env.DB_BACKEND !== 'postgres') {
    throw new Error('Invalid database operation: DB_BACKEND=mongo cannot run Postgres operational tools');
  }
}

export function directPgConfigFromEnv(): DirectPgConfig {
  assertPostgresOperation();
  const connectionString = getEnv().DATABASE_URL_DIRECT.trim();
  if (connectionString.length === 0) {
    throw new Error('Invalid direct Postgres configuration: DATABASE_URL_DIRECT is required');
  }
  return {
    connectionString,
    applicationName: 'plaspool-backup-worker',
    connectTimeoutMs: 10_000,
    queryTimeoutMs: 30_000,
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
