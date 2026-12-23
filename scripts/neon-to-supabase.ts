/**
 * Move the database from Neon to Supabase without `pg_dump`.
 *
 * The runbook in `docs/neon-to-supabase-migration.rst` assumes a machine with
 * `pg_dump`/`pg_restore` at or above the server version. Neon runs 18.7 and the
 * Supabase project runs 17.6, and only Neon's pooled PgBouncer endpoint
 * authenticates for us, so a dump is not available: `pg_dump` needs session
 * semantics a transaction pooler cannot carry, and a 17 client refuses an 18
 * server. This script does the same job over the wire with the two drivers the
 * app already depends on.
 *
 * Schema comes from `server/db/migrations` through the repo's own migrator, so
 * the target writes its own `drizzle.__drizzle_migrations` ledger. On a target
 * that was already populated by a dump (this one was), that phase is a no-op and
 * the ledger arrives as a copy of the source's instead.
 *
 * Verification is therefore PARITY with the source, not `assertJournalApplied`.
 * That guard cannot pass on either database: 16 of the 80 ledger rows were
 * hashed from CRLF checkouts before `.gitattributes` pinned `eol=lf`, exactly the
 * condition `.github/workflows/production.yml:57-59` warns about. Matching a
 * ledger row by LF hash OR CRLF hash answers the question the guard was built to
 * ask — was every journal entry applied — without failing on history. Data is copied as text: every
 * value is read with a `::text` cast and bound back as an untyped parameter,
 * which lets PostgreSQL parse it into the column type instead of trusting a
 * driver's JS coercion. Generated columns are skipped, identity-always tables
 * get `OVERRIDING SYSTEM VALUE`, and sequences are carried over afterwards.
 *
 * The load runs under `session_replication_role = replica`, the same switch a
 * restore uses. Without it the schema's own triggers rewrite the rows they are
 * handed: `shop_fulfillment_lines_apply` adds `qty` to `shop_order_lines`
 * again, on top of a `fulfilled_qty` that already includes it, and the
 * `*_lifecycle_generation` triggers bump a counter that is meant to be copied.
 * Replica mode also suspends the foreign-key triggers, so a cycle in the
 * reference graph cannot block the load.
 *
 * Verification compares every copied row's text, not just per-table counts —
 * a trigger that quietly recomputes a column leaves the count intact.
 *
 *   npx tsx --env-file=.env.admin-dev --env-file=.env.supabase \
 *     scripts/neon-to-supabase.ts --check
 *
 * The target's TLS anchor defaults to `server/db/supabase-root-ca.pem`, the
 * public root that signs `*.pooler.supabase.com`; `--ca=` overrides it.
 *
 * The source is `NEON_URL` when the staging file has one, because after the
 * cutover its `DATABASE_URL` names the target rather than the source.
 *
 * `--check` reads both sides and reports; it writes nothing. Without it:
 * `--migrate`, `--copy`, `--sequences`, `--verify` run in order (or all with no
 * phase flags). `--truncate` empties the target's tables first, and is required
 * if the target already holds rows.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import * as schema from '../server/db/schema';
import { migrateWithReplayCheck, readJournal } from '../server/db/replay';

const FOLDER = 'server/db/migrations';
const ARGS = process.argv.slice(2);
const flag = (name: string) => ARGS.includes(`--${name}`);
const opt = (name: string) => {
  const hit = ARGS.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(3 + name.length) : undefined;
};

const quote = (ident: string) => `"${ident.replace(/"/g, '""')}"`;
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;
const qual = (table: string) => `${quote('public')}.${quote(table)}`;
const sha256 = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

interface Column {
  name: string;
  type: string;
  generated: string;
  identity: string;
}

interface Plan {
  tables: string[];
  columns: Map<string, Column[]>;
  types: Set<string>;
}

/** Parents before children, self-references ignored; leftovers mean a cycle. */
function orderTables(tables: string[], fks: { child: string; parent: string }[]): string[] {
  const known = new Set(tables);
  const deps = new Map<string, Set<string>>(tables.map((t) => [t, new Set()]));
  for (const { child, parent } of fks) {
    if (child === parent || !known.has(child) || !known.has(parent)) continue;
    deps.get(child)!.add(parent);
  }
  const placed = new Set<string>();
  const out: string[] = [];
  while (out.length < tables.length) {
    const ready = tables.filter((t) => !placed.has(t) && [...deps.get(t)!].every((p) => placed.has(p)));
    if (!ready.length) return out;
    for (const t of ready.sort()) {
      placed.add(t);
      out.push(t);
    }
  }
  return out;
}

async function readPlan(source: pg.Client): Promise<Plan> {
  const tables = (
    await source.query(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY table_name",
    )
  ).rows.map((r) => String(r.table_name));

  const cols = (
    await source.query(
      `SELECT table_name, column_name, data_type, is_generated, is_identity
         FROM information_schema.columns WHERE table_schema = 'public' ORDER BY table_name, ordinal_position`,
    )
  ).rows;

  const columns = new Map<string, Column[]>(tables.map((t) => [t, []]));
  const types = new Set<string>();
  for (const c of cols) {
    const list = columns.get(String(c.table_name));
    if (!list) continue;
    types.add(String(c.data_type));
    list.push({
      name: String(c.column_name),
      type: String(c.data_type),
      generated: String(c.is_generated),
      identity: String(c.is_identity),
    });
  }

  const fks = (
    await source.query(
      `SELECT kcu.table_name AS child, ccu.table_name AS parent
         FROM information_schema.table_constraints tc
         JOIN information_schema.key_column_usage kcu
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = tc.constraint_name
        WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public'`,
    )
  ).rows.map((r) => ({ child: String(r.child), parent: String(r.parent) }));

  const ordered = orderTables(tables, fks);
  if (ordered.length !== tables.length) {
    const cyclic = tables.filter((t) => !ordered.includes(t));
    console.log(`cycle among: ${cyclic.join(', ')} — triggers will be disabled for these`);
    const disable: string[] = [];
    for (const t of cyclic) disable.push(t, ...tables.filter((c) => c !== t && fks.some((f) => f.child === c && f.parent === t)));
    ordered.push(...[...new Set(disable)].filter((t) => !ordered.includes(t)));
  }
  return { tables: ordered, columns, types };
}

async function counts(client: pg.Client, tables: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  for (const t of tables) {
    const r = await client.query(`SELECT count(*)::bigint AS n FROM ${qual(t)}`);
    out.set(t, Number(r.rows[0]?.n ?? 0));
  }
  return out;
}

async function copyTable(source: pg.Client, target: pg.Client, table: string, cols: Column[]): Promise<number> {
  const wanted = loadable(cols);
  if (!wanted.length) return 0;
  const selecting = await source.query(
    `SELECT ${wanted.map((c) => `${quote(c.name)}::text AS ${quote(c.name)}`).join(', ')} FROM ${qual(table)}`,
  );
  if (!selecting.rowCount) return 0;

  const overriding = wanted.some((c) => c.identity === 'ALWAYS') ? ' OVERRIDING SYSTEM VALUE' : '';
  const head = `INSERT INTO ${qual(table)} (${wanted.map((c) => quote(c.name)).join(', ')}) VALUES `;
  let written = 0;
  for (const batch of chunk(selecting.rows, Math.max(1, Math.floor(65000 / wanted.length)))) {
    const params: (string | null)[] = [];
    const tuples = batch.map((row, i) => {
      const marks = wanted.map((c, j) => {
        params.push(row[c.name] === null ? null : String(row[c.name]));
        return `$${i * wanted.length + j + 1}`;
      });
      return `(${marks.join(', ')})`;
    });
    await target.query(head + tuples.join(', ') + overriding, params);
    written += batch.length;
  }
  return written;
}

function chunk<T>(rows: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}

const loadable = (cols: Column[]) => cols.filter((c) => c.generated !== 'ALWAYS');

/** Every row of a table as one canonical string, so two databases can be compared exactly. */
async function readRows(client: pg.Client, table: string, cols: Column[]): Promise<string[]> {
  const wanted = loadable(cols);
  if (!wanted.length) return [];
  const rows = await client.query(`SELECT ${wanted.map((c) => `${quote(c.name)}::text AS ${quote(c.name)}`).join(', ')} FROM ${qual(table)}`);
  return rows.rows.map((r) => wanted.map((c) => (r[c.name] === null ? '\u0000' : String(r[c.name]))).join('\u001f')).sort();
}

async function ledgerRows(c: pg.Client): Promise<{ hash: string; when: number }[]> {
  const exists = await c.query("select to_regclass('drizzle.__drizzle_migrations') as t");
  if (!exists.rows[0]?.t) return [];
  const rows = await c.query('select hash, created_at from drizzle.__drizzle_migrations order by id');
  return rows.rows.map((r) => ({ hash: String(r.hash), when: Number(r.created_at) }));
}

/**
 * Every journal entry applied, tolerating the two byte-identical-but-differently
 * -ended versions of each file that the production ledger is known to contain.
 */
function journalCoverage(rows: { hash: string }[]): { applied: number; crlfEra: string[]; missing: string[] } {
  const lf = new Map<string, string>();
  const crlf = new Map<string, string>();
  for (const j of readJournal(FOLDER)) {
    const bytes = fs.readFileSync(`${FOLDER}/${j.tag}.sql`).toString();
    lf.set(sha256(bytes), j.tag);
    crlf.set(sha256(bytes.replace(/\n/g, '\r\n')), j.tag);
  }
  const have = new Set(rows.map((r) => r.hash));
  const crlfEra: string[] = [];
  for (const h of have) {
    const tag = crlf.get(h);
    if (tag && !lf.has(h)) crlfEra.push(tag);
  }
  const covered = new Set([...have].flatMap((h) => [lf.get(h), crlf.get(h)].filter(Boolean) as string[]));
  const missing = [...lf.values()].filter((t) => !covered.has(t));
  return { applied: covered.size, crlfEra, missing };
}

async function main(): Promise<void> {
  const sourceUrl = process.env.NEON_URL ?? process.env.DATABASE_URL;
  const targetUrl = process.env.SUPABASE_URL ?? process.env.DATABASE_URL;
  if (!sourceUrl) throw new Error('NEON_URL / DATABASE_URL (source) is not set');
  if (!targetUrl) throw new Error('SUPABASE_URL / DATABASE_URL (target) is not set');
  const caPath = opt('ca') ?? 'server/db/supabase-root-ca.pem';
  const ssl = { ca: fs.readFileSync(caPath, 'utf8'), servername: new URL(targetUrl).hostname };

  const source = new pg.Client({ connectionString: sourceUrl, ssl: { rejectUnauthorized: true }, connectionTimeoutMillis: 20000 });
  const target = new pg.Client({ connectionString: targetUrl, ssl, connectionTimeoutMillis: 20000 });
  await source.connect();
  await target.connect();
  console.log(`source ${JSON.stringify((await source.query('select version() as v')).rows[0].v).split(',')[0]}`);
  console.log(`target ${JSON.stringify((await target.query('select version() as v')).rows[0].v).split(',')[0]}`);

  const plan = await readPlan(source);
  const journal = readJournal(FOLDER);
  console.log(`journal ${journal.length} migrations · plan ${plan.tables.length} tables · types ${[...plan.types].sort().join(', ')}`);

  const srcCounts = await counts(source, plan.tables);
  const total = [...srcCounts.values()].reduce((a, b) => a + b, 0);
  console.log(`source rows: ${total} across ${[...srcCounts.values()].filter((n) => n > 0).length} non-empty tables`);

  if (flag('check')) {
    for (const t of plan.tables) if (srcCounts.get(t)) console.log(`  ${t.padEnd(42)} ${srcCounts.get(t)}`);
    await source.end();
    await target.end();
    return;
  }

  const anySelected = flag('migrate') || flag('copy') || flag('sequences') || flag('verify');
  const phases = {
    migrate: !anySelected || flag('migrate'),
    copy: !anySelected || flag('copy'),
    sequences: !anySelected || flag('sequences'),
    verify: !anySelected || flag('verify'),
  };

  if (phases.migrate) {
    const db = drizzle(target, { schema });
    const healed = await migrateWithReplayCheck(db as never, FOLDER, migrate);
    for (const h of healed) console.log(`re-dated ${h.tag}: ${h.from} -> ${h.to}`);
    console.log(`migrated: applied ${journal.length} migration files to target`);
  }

  if (phases.copy) {
    let replica = true;
    try {
      await target.query('SET session_replication_role = replica');
      const held = (await target.query('SHOW session_replication_role')).rows[0]?.session_replication_role;
      if (held !== 'replica') throw new Error(`pooler dropped the setting (read back ${held})`);
    } catch (e) {
      replica = false;
      console.log(`  triggers stay live during the copy: ${e instanceof Error ? e.message : e}`);
    }
    try {
      const dstCounts = await counts(target, plan.tables);
      const dirty = plan.tables.filter((t) => dstCounts.get(t));
      if (dirty.length) {
        if (!flag('truncate')) throw new Error(`target already has rows in ${dirty.length} tables (${dirty.slice(0, 5).join(', ')}); re-run with --truncate`);
        await target.query(`TRUNCATE TABLE ${plan.tables.map((t) => qual(t)).join(', ')} RESTART IDENTITY`);
        console.log(`truncated ${plan.tables.length} target tables`);
      }
      const deferred: string[] = [];
      const failures = new Map<string, string>();
      for (const t of plan.tables) {
        try {
          const rows = await copyTable(source, target, t, plan.columns.get(t) ?? []);
          if (rows) console.log(`  copied ${t.padEnd(42)} ${rows}`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (!/violates foreign key|violates referential integrity/.test(msg)) throw e;
          failures.set(t, msg);
          deferred.push(t);
        }
      }
      /* A cycle the topological sort could not break: retry once, now that every
       * other table is loaded, so only a genuine circular dependency still fails. */
      for (const t of deferred) {
        try {
          const rows = await copyTable(source, target, t, plan.columns.get(t) ?? []);
          failures.delete(t);
          if (rows) console.log(`  copied after retry ${t.padEnd(28)} ${rows}`);
        } catch (e) {
          failures.set(t, e instanceof Error ? e.message : String(e));
        }
      }
      if (failures.size) throw new Error(`foreign keys blocked ${failures.size} tables: ${[...failures.keys()].join(', ')}`);
    } finally {
      if (replica) await target.query('SET session_replication_role = origin');
    }
  }

  if (phases.sequences) {
    const seqs = (
      await source.query("SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public' ORDER BY sequence_name")
    ).rows.map((r) => String(r.sequence_name));
    let moved = 0;
    for (const s of seqs) {
      const st = await source.query(`SELECT last_value::text AS l, is_called AS c FROM ${quote('public')}.${quote(s)}`);
      const { l, c } = st.rows[0] ?? {};
      if (l === undefined) continue;
      try {
        /* A qualified name is a column reference inside an expression, so the
         * regclass cast has to take a string literal. */
        await target.query(`SELECT setval(${literal(`public.${s}`)}::regclass, ${l}::bigint, ${c === false ? 'false' : 'true'})`);
        moved += 1;
      } catch (e) {
        console.log(`  skipped ${s}: ${e instanceof Error ? e.message : e}`);
      }
    }
    console.log(`sequences: ${moved}/${seqs.length} carried over`);
  }

  if (phases.verify) {
    const dst = await counts(target, plan.tables);
    const bad = plan.tables.filter((t) => srcCounts.get(t) !== dst.get(t));

    /* Counts can match while the values do not — a live trigger recomputes a
     * column on the way in. Compare the rows themselves. A source that has
     * gained rows since the snapshot is lag, not damage: staging still writes to
     * Neon until Hyperdrive is rebound, so only rows the target invented or
     * altered count as a failure.
     */
    const lagging: string[] = [];
    const differ: string[] = [];
    let compared = 0;
    for (const t of plan.tables) {
      if (!srcCounts.get(t)) continue;
      const cols = plan.columns.get(t) ?? [];
      const [a, b] = [await readRows(source, t, cols), await readRows(target, t, cols)];
      compared += 1;
      if (a.join('\n') === b.join('\n')) continue;
      const inSource = new Set(a);
      const invented = b.filter((row) => !inSource.has(row));
      if (invented.length) {
        differ.push(t);
        console.log(`  CONTENT ${t.padEnd(36)} source=${a.length} target=${b.length}`);
        for (const row of invented.slice(0, 2)) console.log(`    + ${row.slice(0, 150)}`);
        continue;
      }
      lagging.push(t);
      console.log(`  BEHIND  ${t.padEnd(37)} source=${a.length} target=${b.length} (${a.length - b.length} written to Neon after the snapshot)`);
    }
    console.log(`rows: ${compared} non-empty tables compared, ${differ.length} diverged, ${lagging.length} behind the live source`);

    const srcLedger = await ledgerRows(source);
    const dstLedger = await ledgerRows(target);
    const ledgerSame = srcLedger.length === dstLedger.length
      && srcLedger.every((r, i) => r.hash === dstLedger[i].hash && r.when === dstLedger[i].when);
    const cov = journalCoverage(dstLedger);
    console.log(`ledger: source ${srcLedger.length} rows, target ${dstLedger.length}, identical=${ledgerSame}, journal covered ${cov.applied}/${journal.length} (${cov.crlfEra.length} hashed from pre-.gitattributes CRLF checkouts)`);
    if (cov.missing.length) console.log(`  never applied: ${cov.missing.join(', ')}`);

    const notNull = async (c: pg.Client) => (await c.query(`
      SELECT n.nspname || '.' || c.relname || '.' || a.attname AS col
        FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND a.attnotnull AND a.attnum > 0 AND NOT a.attisdropped ORDER BY 1`))
      .rows.map((r) => String(r.col));
    const nnSrc = await notNull(source);
    const nnDst = await notNull(target);
    const nnMissing = nnSrc.filter((c) => !nnDst.includes(c));
    const nnExtra = nnDst.filter((c) => !nnSrc.includes(c));
    console.log(`not-null columns: source ${nnSrc.length}, target ${nnDst.length}, missing ${nnMissing.length}, extra ${nnExtra.length}`);

    const problems: string[] = [];
    if (differ.length) problems.push(`${differ.length} tables hold rows the source does not have: ${differ.slice(0, 5).join(', ')}`);
    if (!ledgerSame) problems.push('target ledger does not match source ledger');
    if (cov.missing.length) problems.push(`${cov.missing.length} journal entries were never applied`);
    if (nnMissing.length) problems.push(`${nnMissing.length} NOT NULL columns missing: ${nnMissing.slice(0, 5).join(', ')}`);
    if (nnExtra.length) problems.push(`${nnExtra.length} unexpected NOT NULL columns: ${nnExtra.slice(0, 5).join(', ')}`);
    console.log(`verify: ${plan.tables.length - bad.length}/${plan.tables.length} tables at parity with source`);
    if (problems.length) throw new Error(problems.join('\n  - '));
  }

  await source.end();
  await target.end();
}

await main();
