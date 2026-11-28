import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getEnv, resetEnvCacheForTests } from './env';

const KEYS = [
  'DB_BACKEND',
  'DATABASE_URL',
  'MONGODB_URI',
  'MONGODB_DB',
  'SESSION_SECRET',
  'APP_ORIGINS',
] as const;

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

describe('provider-conditional database environment', () => {
  it('defaults to postgres and accepts the existing DATABASE_URL configuration', () => {
    process.env.DATABASE_URL = 'postgres://localhost/plaspool';

    expect(getEnv()).toMatchObject({
      DB_BACKEND: 'postgres',
      DATABASE_URL: 'postgres://localhost/plaspool',
      MONGODB_URI: '',
      MONGODB_DB: '',
    });
  });

  it('rejects postgres mode when DATABASE_URL is missing', () => {
    expect(() => getEnv()).toThrow(/DATABASE_URL/);
  });

  it('accepts Mongo-only configuration without DATABASE_URL', () => {
    process.env.DB_BACKEND = 'mongo';
    process.env.MONGODB_URI = 'mongodb://localhost:27017';
    process.env.MONGODB_DB = 'plaspool';

    expect(getEnv()).toMatchObject({
      DB_BACKEND: 'mongo',
      DATABASE_URL: '',
      MONGODB_URI: 'mongodb://localhost:27017',
      MONGODB_DB: 'plaspool',
    });
  });

  it('does not let a stale DATABASE_URL change an explicitly selected Mongo backend', () => {
    process.env.DB_BACKEND = 'mongo';
    process.env.DATABASE_URL = 'postgres://retired/plaspool';
    process.env.MONGODB_URI = 'mongodb://localhost:27017';
    process.env.MONGODB_DB = 'plaspool';

    expect(getEnv().DB_BACKEND).toBe('mongo');
  });

  it('names every missing Mongo variable without exposing values', () => {
    process.env.DB_BACKEND = 'mongo';
    process.env.MONGODB_URI = 'mongodb://secret@localhost:27017';

    let message = '';
    try {
      getEnv();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }

    expect(message).toContain('MONGODB_DB');
    expect(message).not.toContain('secret@localhost');
  });

  it('rejects an unknown backend', () => {
    process.env.DB_BACKEND = 'sqlite';
    process.env.DATABASE_URL = 'postgres://localhost/plaspool';

    expect(() => getEnv()).toThrow(/DB_BACKEND/);
  });

  it('rejects whitespace-only database configuration', () => {
    process.env.DATABASE_URL = '   ';
    expect(() => getEnv()).toThrow(/DATABASE_URL/);

    resetEnvCacheForTests();
    process.env.DB_BACKEND = 'mongo';
    process.env.MONGODB_URI = '   ';
    process.env.MONGODB_DB = 'plaspool';
    expect(() => getEnv()).toThrow(/MONGODB_URI/);
  });
});
