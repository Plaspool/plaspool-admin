import { describe, expect, it, vi } from 'vitest';
import { createMongoClientManager } from './client';

function fakeClient() {
  const client = {
    connect: vi.fn(async () => client),
    db: vi.fn((name: string) => ({ databaseName: name })),
    close: vi.fn(async () => undefined),
  };
  return client;
}

describe('Mongo client lifecycle manager', () => {
  it('shares one connection promise across concurrent callers', async () => {
    const client = fakeClient();
    const factory = vi.fn(() => client);
    const manager = createMongoClientManager({
      uri: 'mongodb://localhost:27017',
      databaseName: 'plaspool',
      clientFactory: factory,
    });

    const [first, second] = await Promise.all([manager.getClient(), manager.getClient()]);

    expect(first).toBe(client);
    expect(second).toBe(client);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(client.connect).toHaveBeenCalledTimes(1);
  });

  it('evicts a failed connection so a later call can retry', async () => {
    const failed = fakeClient();
    failed.connect.mockRejectedValueOnce(new Error('connection refused'));
    const healthy = fakeClient();
    const factory = vi.fn().mockReturnValueOnce(failed).mockReturnValueOnce(healthy);
    const manager = createMongoClientManager({
      uri: 'mongodb://localhost:27017',
      databaseName: 'plaspool',
      clientFactory: factory,
    });

    await expect(manager.getClient()).rejects.toThrow('connection refused');
    await expect(manager.getClient()).resolves.toBe(healthy);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('closes a request-scoped client after success', async () => {
    const client = fakeClient();
    const manager = createMongoClientManager({
      uri: 'mongodb://localhost:27017',
      databaseName: 'plaspool',
      requestScoped: true,
      clientFactory: () => client,
    });

    await manager.withRequestScope(async ({ db }) => {
      expect(db.databaseName).toBe('plaspool');
    });

    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('closes a request-scoped client and rethrows when the callback fails', async () => {
    const client = fakeClient();
    const manager = createMongoClientManager({
      uri: 'mongodb://localhost:27017',
      databaseName: 'plaspool',
      requestScoped: true,
      clientFactory: () => client,
    });

    await expect(
      manager.withRequestScope(async () => {
        throw new Error('route failed');
      }),
    ).rejects.toThrow('route failed');

    expect(client.close).toHaveBeenCalledTimes(1);
  });

  it('clears the cached client when the manager closes', async () => {
    const first = fakeClient();
    const second = fakeClient();
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const manager = createMongoClientManager({
      uri: 'mongodb://localhost:27017',
      databaseName: 'plaspool',
      clientFactory: factory,
    });

    await manager.getClient();
    await manager.close();
    await manager.getClient();

    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).not.toHaveBeenCalled();
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it('passes bounded pool and timeout options to the driver factory', async () => {
    const client = fakeClient();
    const factory = vi.fn(() => client);
    const manager = createMongoClientManager({
      uri: 'mongodb://localhost:27017',
      databaseName: 'plaspool',
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 8_000,
      connectTimeoutMS: 8_000,
      socketTimeoutMS: 20_000,
      clientFactory: factory,
    });

    await manager.getClient();

    expect(factory).toHaveBeenCalledWith('mongodb://localhost:27017', {
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 8_000,
      connectTimeoutMS: 8_000,
      socketTimeoutMS: 20_000,
      retryWrites: true,
      retryReads: true,
    });
  });

  it('rejects empty Mongo configuration before constructing a client', async () => {
    const factory = vi.fn(() => fakeClient());
    const manager = createMongoClientManager({
      uri: '',
      databaseName: '',
      clientFactory: factory,
    });

    await expect(manager.getClient()).rejects.toThrow(/MONGODB_URI/);
    await expect(manager.getDb()).rejects.toThrow(/MONGODB_URI/);
    expect(factory).not.toHaveBeenCalled();
  });
});
