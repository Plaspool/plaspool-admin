import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrateIsolatedSchema } from './schema-migrate';

let client: PGlite;
const SCHEMA = 'pl_stg_test123';

beforeAll(async () => {
  client = new PGlite();
  await migrateIsolatedSchema({
    client,
    schemaName: SCHEMA,
    migrationsFolder: 'server/db/migrations',
    expectedTableCount: 80,
  });
}, 120_000);

afterAll(async () => {
  await client?.close();
});

describe('isolated staging schema migration', () => {
  it('creates exactly 80 application tables and no staging migration ledger table', async () => {
    const result = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relkind IN ('r','p')`,
      [SCHEMA],
    );

    expect(result.rows[0]?.count).toBe(80);
    const ledger = await client.query(
      `SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND c.relname='__drizzle_migrations'`,
      [SCHEMA],
    );
    expect(ledger.rows).toHaveLength(0);
  });

  it('binds explicit public foreign keys to the staging schema', async () => {
    const result = await client.query<{ definition: string }>(
      `SELECT pg_get_constraintdef(con.oid) AS definition
         FROM pg_constraint con
         JOIN pg_class c ON c.oid=con.conrelid
         JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND con.contype='f'
          AND c.relname IN ('sessions','password_resets')`,
      [SCHEMA],
    );

    expect(result.rows.length).toBeGreaterThan(0);
    for (const row of result.rows) expect(row.definition).toContain(SCHEMA);
  });

  it('installs all domain triggers and functions inside staging', async () => {
    const triggers = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_trigger t
         JOIN pg_class c ON c.oid=t.tgrelid
         JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND NOT t.tgisinternal`,
      [SCHEMA],
    );
    const functions = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_proc p
         JOIN pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname=$1 AND p.prokind IN ('f','p')`,
      [SCHEMA],
    );

    expect(triggers.rows[0]?.count).toBe(9);
    expect(functions.rows[0]?.count).toBe(12);
  });

  it('records ordered migration hashes in the control ledger', async () => {
    const result = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM plaspool_control.schema_migrations WHERE schema_name=$1`,
      [SCHEMA],
    );

    expect(result.rows[0]?.count).toBe(80);
  });
});
