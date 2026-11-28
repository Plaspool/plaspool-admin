import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getDb } from './client';
import { resetEnvCacheForTests } from '../env';

const KEYS = ['DB_BACKEND', 'DATABASE_URL', 'MONGODB_URI', 'MONGODB_DB', 'SESSION_SECRET', 'APP_ORIGINS'] as const;
let saved: Record<(typeof KEYS)[number], string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]])) as typeof saved;
  for (const key of KEYS) delete process.env[key];
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters';
  process.env.APP_ORIGINS = 'http://localhost:5173';
  process.env.DB_BACKEND = 'mongo';
  process.env.MONGODB_URI = 'mongodb://localhost:27017';
  process.env.MONGODB_DB = 'plaspool';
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

describe('Postgres backend boundary', () => {
  it('refuses a stale Postgres URL when Mongo is authoritative', () => {
    process.env.DATABASE_URL = 'postgres://retired/plaspool';

    expect(() => getDb()).toThrow(/DB_BACKEND.*mongo/i);
  });

  it('reports a backend mismatch instead of a Neon URL error when no Postgres URL exists', () => {
    expect(() => getDb()).toThrow(/DB_BACKEND.*mongo/i);
  });
});
