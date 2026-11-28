import path from 'node:path';
import { MongoMemoryReplSet } from 'mongodb-memory-server-core';

let active: MongoMemoryReplSet | null = null;

export async function startMongoReplSet(): Promise<{ uri: string; stop: () => Promise<void> }> {
  if (active) throw new Error('Mongo test replica set is already running');
  const systemBinary = process.env.MONGOMS_SYSTEM_BINARY ?? (
    process.platform === 'win32'
      ? path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'MongoDB', 'Server', '7.0', 'bin', 'mongod.exe')
      : undefined
  );
  active = await MongoMemoryReplSet.create({
    binary: { version: '7.0.8', ...(systemBinary ? { systemBinary } : {}) },
    instanceOpts: [{ launchTimeout: 30_000 }],
    replSet: {
      count: 1,
      name: 'rs0',
      dbName: 'plaspool_test',
      ip: '127.0.0.1',
      storageEngine: 'wiredTiger',
      auth: { enable: false },
      configSettings: { electionTimeoutMillis: 5_000 },
    },
  });
  const instance = active;
  return {
    uri: instance.getUri('plaspool_test'),
    async stop() {
      await instance.stop();
      active = null;
    },
  };
}
