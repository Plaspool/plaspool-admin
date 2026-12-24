/**
 * READ-ONLY: dump `drizzle.__drizzle_migrations` to a JSON file.
 *
 * Take one before every `db:migrate`, and keep the artifact. The ledger is the
 * only record this project has of which DDL actually landed — the journal says
 * what a checkout *would* apply, and this repo's ledgers have hand-inserted rows
 * whose hashes never matched a file (see `server/db/preflight.ts`). If a migrate
 * goes wrong, this dump is what lets the rows be put back.
 *
 *   npx tsx scripts/backup-ledger.ts ledger-before.json
 *
 * Reads `process.env.DATABASE_URL` directly rather than going through `getEnv()`,
 * for the reason given in `scripts/probe-ledger.ts`: a backup that refuses to run
 * because a deployment's SESSION_SECRET is unset is a backup that does not exist.
 *
 * Read-only by construction, same contract as `db:preflight`: one client,
 * `BEGIN READ ONLY`, and the server's own `transaction_read_only` is asserted
 * rather than trusted, because a pooler may discard the read-only startup
 * parameter. A write here fails at the server with 25006.
 */
import { writeFile } from 'node:fs/promises';
import pg from 'pg';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set.');
  process.exit(1);
}
const out = process.argv[2] ?? 'ledger-backup.json';

const client = new pg.Client({
  connectionString: url,
  application_name: 'plaspool-admin-ledger-backup',
});
await client.connect();
try {
  await client.query('BEGIN READ ONLY');
  const self = (
    await client.query(
      `select current_database() as database, current_user as "user",
              current_setting('transaction_read_only') as read_only`,
    )
  ).rows[0];
  if (self?.read_only !== 'on') throw new Error('connection is not read-only; aborting before any query');

  const rows = (
    await client.query('select id, hash, created_at from drizzle.__drizzle_migrations order by id')
  ).rows.map((r) => ({ id: Number(r.id), hash: String(r.hash), created_at: String(r.created_at) }));
  const high = rows.reduce((max, r) => (Number(r.created_at) > max ? Number(r.created_at) : max), 0);

  /* Never print the URL: it carries the password. Database and role are enough
     to tell staging from production, and the pooler normalises `current_user` to
     `postgres`, so the project ref in the URL is the only reliable identity —
     which is why the workflow that calls this checks it separately. */
  console.log(`database=${self.database} user=${self.user} rows=${rows.length} high_water=${high || '(empty)'}`);

  await writeFile(out, `${JSON.stringify({ takenAt: new Date().toISOString(), database: self.database, count: rows.length, highWater: high, rows }, null, 2)}\n`, 'utf8');
  console.log(`wrote ${rows.length} ledger row(s) to ${out}`);
} finally {
  await client.end();
}
