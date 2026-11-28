import type { MongoClientOptions } from 'mongodb';

export interface MongoDatabaseLike {
  readonly databaseName: string;
}

export interface MongoConnection {
  connect(): Promise<MongoConnection>;
  db(name: string): MongoDatabaseLike;
  close(): Promise<void>;
}

export type MongoClientFactory = (
  uri: string,
  options: MongoClientOptions,
) => MongoConnection | Promise<MongoConnection>;

export interface MongoClientManagerConfig {
  uri: string;
  databaseName: string;
  requestScoped?: boolean;
  maxPoolSize?: number;
  serverSelectionTimeoutMS?: number;
  connectTimeoutMS?: number;
  socketTimeoutMS?: number;
  clientFactory?: MongoClientFactory;
}

export interface MongoRequestScope {
  client: MongoConnection;
  db: MongoDatabaseLike;
}

export interface MongoClientManager {
  getClient(): Promise<MongoConnection>;
  getDb(): Promise<MongoDatabaseLike>;
  withRequestScope<T>(fn: (scope: MongoRequestScope) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * Production factory. Kept lazy so importing the manager never opens a socket
 * and tests can inject a real-shaped fake without loading the driver.
 */
export const defaultMongoClientFactory: MongoClientFactory = async (uri, options) => {
  const { MongoClient } = await import('mongodb');
  return new MongoClient(uri, options) as unknown as MongoConnection;
};

function validateConfig(config: MongoClientManagerConfig): void {
  if (config.uri.length === 0) {
    throw new Error('Invalid Mongo configuration: MONGODB_URI is required');
  }
  if (config.databaseName.length === 0) {
    throw new Error('Invalid Mongo configuration: MONGODB_DB is required');
  }
}

/**
 * A manager owns exactly one URI. Changing deployments creates a new manager;
 * it never silently reuses a pool for a different authoritative database.
 */
export function createMongoClientManager(
  config: MongoClientManagerConfig,
): MongoClientManager {
  const factory = config.clientFactory ?? defaultMongoClientFactory;
  const options: MongoClientOptions = {
    maxPoolSize: config.requestScoped ? 1 : (config.maxPoolSize ?? 10),
    serverSelectionTimeoutMS: config.serverSelectionTimeoutMS ?? 8_000,
    connectTimeoutMS: config.connectTimeoutMS ?? 8_000,
    socketTimeoutMS: config.socketTimeoutMS ?? 20_000,
    retryWrites: true,
    retryReads: true,
  };

  let cached: Promise<MongoConnection> | null = null;

  async function connectNewClient(): Promise<MongoConnection> {
    const client = await factory(config.uri, options);
    try {
      await client.connect();
      return client;
    } catch (error) {
      try {
        await client.close();
      } catch {
        // Preserve the connection error; cleanup failure must not hide it.
      }
      throw error;
    }
  }

  async function getClient(): Promise<MongoConnection> {
    validateConfig(config);
    if (cached) return cached;

    const pending = connectNewClient();
    cached = pending;
    void pending.catch(() => {
      if (cached === pending) cached = null;
    });
    return pending;
  }

  async function getDb(): Promise<MongoDatabaseLike> {
    const client = await getClient();
    return client.db(config.databaseName);
  }

  async function withRequestScope<T>(
    fn: (scope: MongoRequestScope) => Promise<T>,
  ): Promise<T> {
    validateConfig(config);
    const client = await factory(config.uri, { ...options, maxPoolSize: 1 });
    try {
      await client.connect();
      return await fn({ client, db: client.db(config.databaseName) });
    } finally {
      await client.close();
    }
  }

  async function close(): Promise<void> {
    const pending = cached;
    cached = null;
    if (!pending) return;
    const client = await pending.catch(() => null);
    if (client) await client.close();
  }

  return { getClient, getDb, withRequestScope, close };
}
