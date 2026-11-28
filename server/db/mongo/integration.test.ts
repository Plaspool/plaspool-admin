import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MongoClient } from 'mongodb';
import { startMongoReplSet } from '../../test/mongo-replset';
import { createMongoClientManager } from './client';

let uri: string;
let stop: () => Promise<void>;
let client: MongoClient;

beforeAll(async () => {
  const fixture = await startMongoReplSet();
  uri = fixture.uri;
  stop = fixture.stop;
  client = new MongoClient(uri, {
    maxPoolSize: 5,
    retryWrites: true,
    w: 'majority',
    journal: true,
    wtimeoutMS: 5_000,
    readConcern: { level: 'majority' },
  });
  await client.connect();
}, 60_000);

afterAll(async () => {
  await client?.close();
  await stop?.();
}, 30_000);

describe('Mongo replica-set conformance', () => {
  it('reports a writable single-node replica set', async () => {
    const hello = await client.db('admin').command({ hello: 1 });
    expect(hello.setName).toBe('rs0');
    expect(hello.isWritablePrimary).toBe(true);
  });

  it('commits multi-document transactions with majority durability', async () => {
    const db = client.db('plaspool_test');
    await db.collection<{ _id: string; value: number }>('tx_commit').deleteMany({});
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        await db.collection<{ _id: string; value: number }>('tx_commit').insertOne({ _id: 'a', value: 1 }, { session });
        await db.collection<{ _id: string; value: number }>('tx_commit').insertOne({ _id: 'b', value: 2 }, { session });
      }, {
        readConcern: { level: 'majority' },
        writeConcern: { w: 'majority', j: true, wtimeoutMS: 5_000 },
        readPreference: 'primary',
      });
    } finally {
      await session.endSession();
    }
    expect(await db.collection<{ _id: string; value: number }>('tx_commit').countDocuments({})).toBe(2);
  });

  it('rolls back every write when a transaction aborts', async () => {
    const db = client.db('plaspool_test');
    await db.collection<{ _id: string; value: number }>('tx_abort').deleteMany({});
    const session = client.startSession();
    try {
      await expect(session.withTransaction(async () => {
        await db.collection<{ _id: string; value: number }>('tx_abort').insertOne({ _id: 'a', value: 1 }, { session });
        await db.collection<{ _id: string; value: number }>('tx_abort').insertOne({ _id: 'b', value: 2 }, { session });
        throw new Error('abort');
      }, {
        readConcern: { level: 'majority' },
        writeConcern: { w: 'majority', j: true, wtimeoutMS: 5_000 },
        readPreference: 'primary',
      })).rejects.toThrow('abort');
    } finally {
      await session.endSession();
    }
    expect(await db.collection<{ _id: string; value: number }>('tx_abort').countDocuments({})).toBe(0);
  });

  it('supports isolated request-scoped clients through the lifecycle manager', async () => {
    const manager = createMongoClientManager({ uri, databaseName: 'plaspool_test', requestScoped: true });
    await manager.withRequestScope(async ({ client: scoped }) => {
      const actual = scoped as unknown as MongoClient;
      const db = actual.db('plaspool_test');
      await db.collection<{ _id: string; value: number }>('request_scope').replaceOne({ _id: 'one' }, { value: 1 }, { upsert: true });
    });
    await manager.withRequestScope(async ({ client: scoped }) => {
      const actual = scoped as unknown as MongoClient;
      const db = actual.db('plaspool_test');
      const row = await db.collection<{ _id: string; value: number }>('request_scope').findOne({ _id: 'one' });
      expect(row?.value).toBe(1);
    });
    await expect(manager.getClient()).rejects.toThrow(/request-scoped/i);
  });
});
