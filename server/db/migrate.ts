/**
 * Apply the checked-in migrations to the configured database. `npm run db:migrate`.
 *
 * Nothing else applies them. Before this file the schema existed only inside
 * PGlite, rebuilt from `server/db/migrations/` by every test run — so the suite
 * was green against a schema no real database had ever seen.
 *
 * Two deliberate choices:
 *
 * - **`drizzle-orm/node-postgres/migrator`, not `drizzle-kit migrate`.** The
 *   migrator applies the checked-in SQL through the same driver `client.ts`
 *   builds its handle with, so a migration can never pass against a different
 *   wire path than the one serving requests — and `readLedger`'s `result.rows`
 *   only exists on that driver's shape. `drizzle-kit migrate` would diff against
 *   `meta/0000_snapshot.json` (see `drizzle.config.ts`).
 * - **`generate` then `migrate`, never `push`.** See the warning in
 *   `drizzle.config.ts`: `push` diffs against `meta/0000_snapshot.json`, which
 *   does not know about the hand-appended search DDL, and would drop it.
 *
 * The full application environment must be present — this goes through
 * `getEnv()` rather than reading `process.env.DATABASE_URL` directly, so a
 * migration cannot be run against a deployment whose configuration would fail
 * to boot.
 */
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import * as schema from './schema';
import type { Db } from './client';
import { migrateWithReplayCheck } from './replay';
import { getEnv } from '../env';

/** The one folder. `server/test/harness.ts` migrates PGlite from the same path. */
export const MIGRATIONS_FOLDER = 'server/db/migrations';

const pool = new pg.Pool({ connectionString: getEnv().DATABASE_URL, application_name: 'plaspool-admin-migrate' });
const db = drizzle(pool, { schema });

/*
 * NOT a bare `migrate()`. The migrator applies a migration only when the highest
 * `created_at` already recorded is BELOW its `folderMillis`, so a database that
 * recorded a future-dated `when` silently skips everything dated under it and
 * this command still exits 0. `migrateWithReplayCheck` re-dates the ledger to
 * match the journal first, and reconciles the two afterwards, so a skip is a
 * failed command rather than a success message — see `server/db/replay.ts`.
 */
const healed = await migrateWithReplayCheck(db as unknown as Db, MIGRATIONS_FOLDER, migrate);
for (const { tag, from, to } of healed) {
  // eslint-disable-next-line no-console -- this is a CLI entrypoint
  console.log(`re-dated ${tag} in drizzle.__drizzle_migrations: ${from} -> ${to}`);
}
await pool.end();
// eslint-disable-next-line no-console -- this is a CLI entrypoint
console.log(`applied migrations from ${MIGRATIONS_FOLDER}`);
