import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';
import { migrateIsolatedSchema } from '../db/schema-migrate';
import { cloneStageToCandidate, promoteCandidate } from './candidate';

let client: PGlite;
const STAGING = 'pl_stg_candidate1';
const CANDIDATE = 'pl_can_candidate1';

beforeAll(async () => {
  client = new PGlite();
  await migrateIsolatedSchema({ client, schemaName: STAGING, migrationsFolder: 'server/db/migrations', expectedTableCount: 80 });
  await client.query(
    `INSERT INTO ${STAGING}.users (id, email, password_hash, display_name, role, created_at)
     VALUES ('11111111-1111-4111-8111-111111111111', 'stage@test.local', 'hash', 'Stage', 'owner', 1)`,
  );
  await cloneStageToCandidate({ client, stagingSchema: STAGING, candidateSchema: CANDIDATE, migrationsFolder: 'server/db/migrations', expectedTableCount: 80 });
}, 120_000);

afterAll(async () => {
  await client?.close();
});

describe('candidate generation', () => {
  it('copies staging rows without mutating verified staging', async () => {
    const stage = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${STAGING}.users`);
    const candidate = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${CANDIDATE}.users`);

    expect(stage.rows[0]?.count).toBe(1);
    expect(candidate.rows[0]?.count).toBe(1);
    await client.query(`DELETE FROM ${CANDIDATE}.users`);
    const stageAfter = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${STAGING}.users`);
    expect(stageAfter.rows[0]?.count).toBe(1);
  });

  it('restores all triggers after the copy', async () => {
    const result = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM pg_trigger t
         JOIN pg_class c ON c.oid=t.tgrelid
         JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname=$1 AND NOT t.tgisinternal AND t.tgenabled='O'`,
      [CANDIDATE],
    );
    expect(result.rows[0]?.count).toBe(9);
  });
});

describe('candidate promotion', () => {
  it('atomically swaps schemas and advances authority', async () => {
    await client.query('CREATE SCHEMA IF NOT EXISTS plaspool_control');
    await client.query(`CREATE TABLE IF NOT EXISTS plaspool_control.authority (
      id integer PRIMARY KEY, generation text NOT NULL, live_schema text NOT NULL,
      retired_schema text, archive_hash text, import_id uuid, version bigint NOT NULL, updated_at bigint NOT NULL
    )`);
    await client.query(`CREATE TABLE IF NOT EXISTS plaspool_control.barrier (
      id integer PRIMARY KEY, closed boolean NOT NULL, generation text NOT NULL, updated_at bigint NOT NULL
    )`);
    await client.query("INSERT INTO plaspool_control.authority VALUES (1,'genesis','public',NULL,NULL,NULL,1,0) ON CONFLICT (id) DO NOTHING");
    await client.query("INSERT INTO plaspool_control.barrier VALUES (1,false,'genesis',0) ON CONFLICT (id) DO NOTHING");
    await client.query('CREATE TABLE IF NOT EXISTS public.promotion_marker (value text)');
    await client.query("INSERT INTO public.promotion_marker VALUES ('old')");
    await client.query(`CREATE TABLE IF NOT EXISTS ${CANDIDATE}.promotion_marker (value text)`);
    await client.query(`INSERT INTO ${CANDIDATE}.promotion_marker VALUES ('new')`);

    const result = await promoteCandidate({
      client,
      candidateSchema: CANDIDATE,
      expectedGeneration: 'genesis',
      expectedAuthorityVersion: 1,
      newGeneration: 'gen-2',
      archiveHash: 'hash-1',
      importId: '33333333-3333-4333-8333-333333333333',
      now: 100,
      disasterMode: true,
      acknowledgeDataLoss: true,
    });

    expect(result.generation).toBe('gen-2');
    const marker = await client.query<{ value: string }>('SELECT value FROM public.promotion_marker');
    expect(marker.rows[0]?.value).toBe('new');
    const authority = await client.query('SELECT generation, version FROM plaspool_control.authority WHERE id=1');
    expect(authority.rows[0]).toMatchObject({ generation: 'gen-2', version: 2 });
  });

  it('rolls back when the authority version does not match', async () => {
    await expect(promoteCandidate({
      client,
      candidateSchema: 'pl_can_missing',
      expectedGeneration: 'genesis',
      expectedAuthorityVersion: 999,
      newGeneration: 'gen-3',
      archiveHash: 'hash-2',
      importId: '44444444-4444-4444-8444-444444444444',
      now: 200,
      disasterMode: true,
      acknowledgeDataLoss: true,
    })).rejects.toThrow(/authority/i);
  });
});
