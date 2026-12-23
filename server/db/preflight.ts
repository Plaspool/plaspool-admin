/**
 * Report what `drizzle.__drizzle_migrations` and the checked-in journal disagree
 * about, without changing either. `npm run db:preflight`.
 *
 * Read-only by construction: every query runs on one client inside
 * `BEGIN READ ONLY`, asserted against `current_setting('transaction_read_only')`
 * rather than trusted, so a write fails at the server with 25006 even if a
 * pooler discards the read-only startup parameter.
 *
 * Exits non-zero only for a genuine gap — a journal entry the database has
 * neither recorded by hash nor paired by `created_at`. Hash-only disagreement is
 * bookkeeping, and reporting it as pending would block a deploy for rows whose
 * DDL is already in the schema.
 */
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import { readJournal } from './replay';
import { scrubDriverError } from './client';
import { getEnv } from '../env';

const MIGRATIONS_FOLDER = 'server/db/migrations';

export async function main(): Promise<number> {
  const client = new pg.Client({
    connectionString: getEnv().DATABASE_URL,
    application_name: 'plaspool-admin-preflight',
  });
  await client.connect();
  try {
    await client.query('BEGIN READ ONLY');
    const self = (await client.query(
      `select current_database() as database, current_user as "user",
              current_setting('transaction_read_only') as read_only`,
    )).rows[0];
    if (self?.read_only !== 'on') throw new Error('connection is not read-only; aborting before any query');

    console.log(`database=${self.database} user=${self.user}`);

    const journal = readJournal(MIGRATIONS_FOLDER);
    const ledger = (await client.query('select id, hash, created_at from drizzle.__drizzle_migrations order by id'))
      .rows.map((r) => ({ id: Number(r.id), hash: String(r.hash), createdAt: Number(r.created_at) }));
    if (!ledger.length) console.log('ledger is empty');

    const byJournalHash = new Set(journal.map((j) => j.hash));
    const byLedgerHash = new Map(ledger.map((r) => [r.hash, r]));
    const orphans = ledger.filter((r) => !byJournalHash.has(r.hash));
    const orphanWhen = new Set(orphans.map((r) => r.createdAt));

    const unrecorded = journal.filter((j) => !byLedgerHash.has(j.hash));
    const bookkeeping = unrecorded.filter((j) => orphanWhen.has(j.when));
    const pending = unrecorded.filter((j) => !orphanWhen.has(j.when));
    const misdated = journal.filter((j) => {
      const row = byLedgerHash.get(j.hash);
      return row !== undefined && row.createdAt !== j.when;
    });
    const highWater = ledger.length ? Math.max(...ledger.map((r) => r.createdAt)) : 0;
    const skipped = pending.filter((j) => j.when <= highWater);
    const applyable = pending.filter((j) => j.when > highWater);

    console.log(`ledger=${ledger.length} journal=${journal.length} high_water=${highWater}`);
    console.log(`unrecorded=${unrecorded.length} (bookkeeping ${bookkeeping.length}, pending ${pending.length}) misdated=${misdated.length} orphan_rows=${orphans.length}`);
    for (const j of bookkeeping) console.log(`  BOOKKEEPING ${j.tag}: no row hashes to this file, but a row is dated ${j.when}`);
    for (const j of misdated) console.log(`  MISDATE ${j.tag}: ledger ${byLedgerHash.get(j.hash)?.createdAt} journal ${j.when}`);
    for (const o of orphans) console.log(`  ORPHAN row ${o.id} dated ${o.createdAt}: no journal file hashes to it`);
    for (const j of applyable) console.log(`  PENDING ${j.tag}: would apply (above high water)`);
    for (const j of skipped) console.log(`  PENDING ${j.tag}: would be SKIPPED, dated ${j.when} <= high water ${highWater}`);

    if (pending.length) {
      console.error(`\n✗ ${pending.length} migration(s) are not applied to ${self.database}. Deploy would ship code ahead of its schema.\n`);
      return 1;
    }
    console.log(`\n✓ nothing pending for ${self.database}; ${bookkeeping.length} hash-only disagreement(s) left untouched.\n`);
    return 0;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    await client.end();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().then(
    (code) => process.exit(code),
    (err: unknown) => {
      const safe = scrubDriverError(err);
      console.error(`\n✗ ${safe instanceof Error ? safe.message : 'failed'}\n`);
      process.exit(1);
    },
  );
}
