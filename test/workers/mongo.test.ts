import { describe, expect, it, vi } from 'vitest';
import { createMongoClientManager } from '../../server/db/mongo/client';

function fakeClient() {
  const client = {
    connect: vi.fn(async () => client),
    db: vi.fn((name: string) => ({ databaseName: name })),
    close: vi.fn(async () => undefined),
  };
  return client;
}

describe('Mongo lifecycle inside workerd', () => {
  it('creates and closes isolated request-scoped clients', async () => {
    const first = fakeClient();
    const second = fakeClient();
    const factory = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
    const manager = createMongoClientManager({
      uri: 'mongodb://127.0.0.1:27017',
      databaseName: 'plaspool',
      requestScoped: true,
      clientFactory: factory,
    });

    await manager.withRequestScope(async ({ db }) => expect(db.databaseName).toBe('plaspool'));
    await manager.withRequestScope(async ({ db }) => expect(db.databaseName).toBe('plaspool'));

    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    await expect(manager.getClient()).rejects.toThrow(/request-scoped/i);
  });
});
