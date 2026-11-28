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
  timeoutMS?: number;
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

function requirePositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`Invalid Mongo configuration: ${name} must be a positive safe integer`);
  }
}

/**
 * A manager owns exactly one URI. Changing deployments creates a new manager;
 * it never silently reuses a pool for a different authoritative database.
 */
export function createMongoClientManager(
  config: MongoClientManagerConfig,
): MongoClientManager {
  const uri = config.uri;
  const databaseName = config.databaseName;
  const requestScoped = config.requestScoped === true;
  const factory = config.clientFactory ?? defaultMongoClientFactory;
  const options: MongoClientOptions = {
    maxPoolSize: requestScoped ? 1 : (config.maxPoolSize ?? 10),
    serverSelectionTimeoutMS: config.serverSelectionTimeoutMS ?? 8_000,
    connectTimeoutMS: config.connectTimeoutMS ?? 8_000,
    socketTimeoutMS: config.socketTimeoutMS ?? 20_000,
    timeoutMS: config.timeoutMS ?? 30_000,
    w: 'majority',
    journal: true,
    wtimeoutMS: 5_000,
    readConcern: { level: 'majority' },
    retryWrites: true,
    retryReads: true,
  };

  function validateManager(): void {
    if (uri.trim().length === 0) {
      throw new Error('Invalid Mongo configuration: MONGODB_URI is required');
    }
    if (databaseName.trim().length === 0) {
      throw new Error('Invalid Mongo configuration: MONGODB_DB is required');
    }
    requirePositiveInteger('maxPoolSize', Number(options.maxPoolSize));
    requirePositiveInteger('serverSelectionTimeoutMS', Number(options.serverSelectionTimeoutMS));
    requirePositiveInteger('connectTimeoutMS', Number(options.connectTimeoutMS));
    requirePositiveInteger('socketTimeoutMS', Number(options.socketTimeoutMS));
    requirePositiveInteger('timeoutMS', Number(options.timeoutMS));
  }

  let cached: Promise<MongoConnection> | null = null;

  async function connectNewClient(): Promise<MongoConnection> {
    const client = await factory(uri, options);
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
    if (requestScoped) {
      throw new Error('Mongo request-scoped mode requires withRequestScope(); pooled access is disabled');
    }
    validateManager();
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
    return client.db(databaseName);
  }

  async function withRequestScope<T>(
    fn: (scope: MongoRequestScope) => Promise<T>,
  ): Promise<T> {
    validateManager();
    const client = await factory(uri, { ...options, maxPoolSize: 1 });
    let result!: T;
    let failed = false;
    let primaryError: unknown;
    let cleanupFailed = false;
    let cleanupError: unknown;
    try {
      await client.connect();
      result = await fn({ client, db: client.db(databaseName) });
    } catch (error) {
      failed = true;
      primaryError = error;
    } finally {
      try {
        await client.close();
      } catch (error) {
        cleanupFailed = true;
        cleanupError = error;
      }
    }
    if (failed) throw primaryError;
    if (cleanupFailed) throw cleanupError;
    return result;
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
