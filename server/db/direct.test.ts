import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { directPgConfigFromEnv } from './direct';
import { resetEnvCacheForTests } from '../env';

const KEYS = ['DB_BACKEND', 'DATABASE_URL', 'DATABASE_URL_DIRECT', 'MONGODB_URI', 'MONGODB_DB', 'SESSION_SECRET', 'APP_ORIGINS'] as const;
let saved: Record<(typeof KEYS)[number], string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]])) as typeof saved;
  for (const key of KEYS) delete process.env[key];
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters';
  process.env.APP_ORIGINS = 'http://localhost:5173';
  resetEnvCacheForTests();
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetEnvCacheForTests();
});

describe('direct Postgres operation configuration', () => {
  it('requires an explicit direct URL instead of transforming the request URL', () => {
    process.env.DATABASE_URL = 'postgres://pooled/plaspool';

    expect(() => directPgConfigFromEnv()).toThrow(/DATABASE_URL_DIRECT/);
  });

  it('accepts a direct URL in Postgres mode and applies bounded defaults', () => {
    process.env.DATABASE_URL = 'postgres://pooled/plaspool';
    process.env.DATABASE_URL_DIRECT = 'postgres://direct/plaspool';

    expect(directPgConfigFromEnv()).toEqual({
      connectionString: 'postgres://direct/plaspool',
      applicationName: 'plaspool-backup-worker',
      connectTimeoutMs: 10_000,
      queryTimeoutMs: 300_000,
    });
  });

  it('refuses direct Postgres operations in Mongo mode even with a stale URL', () => {
    process.env.DB_BACKEND = 'mongo';
    process.env.MONGODB_URI = 'mongodb://localhost:27017';
    process.env.MONGODB_DB = 'plaspool';
    process.env.DATABASE_URL_DIRECT = 'postgres://retired/plaspool';

    expect(() => directPgConfigFromEnv()).toThrow(/DB_BACKEND.*mongo/i);
  });
});
