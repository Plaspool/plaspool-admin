/**
 * Give the launch era a catalogue: copy the pre-launch products into launch-era
 * DRAFTS, with no variant, no price, no stock and no ladder.
 *
 * ═══ WHY A SCRIPT AND NOT A ROUTE ═══
 *
 * The era switch is a read boundary — `LAUNCH_AT` splits the timestamped rows in
 * half, so nothing had to be written to make the old ORDERS readable as
 * pre-launch. Products are different: the shop cannot open on an empty shelf, and
 * the launch half of the catalogue does not exist until something creates it.
 *
 * It is not an admin endpoint because it is not a thing an operator should be able
 * to press twice by accident, and it is not automatic because the day the code
 * deploys is not necessarily the day the copy should happen. One run, by hand,
 * against one database, with `--check` first. `adopt-guest-orders.ts` is the
 * precedent this follows: same shape, same idempotence, same refusal to guess.
 *
 * ═══ WHY THE COPY KEEPS MERCHANDISING AND DROPS COMMERCE ═══
 *
 * Kept: title, the description document, category, tags, the images, the SEO pair,
 * the overview. Retyping those is work nobody wants, and they are what the product
 * IS.
 *
 * Dropped: everything that decides what a customer pays or receives. No variants,
 * so no SKU, price, stock, backorder flag or weight; no bulk-discount override; no
 * mystery-box mode. That is not caution, it is the brief — "no stock backorderable
 * disabled no pricing information set nothing nothing" — and the alternative is a
 * storefront that goes live selling last year's numbers to real people because a
 * script thought the price was still right.
 *
 * Not cloning VARIANTS is also the only option that is technically possible:
 * `shop_variants_sku_unique` is UNIQUE across the whole table (0100), so a copied
 * SKU is a 23505, and re-minting SKUs would manufacture addresses for parcels that
 * no warehouse has ever heard of. Migration 1340 gave `slug` a per-era namespace
 * precisely so the PRODUCT could keep its handle; the SKU is a different kind of
 * identifier and was never in scope.
 *
 * ═══ THE ONE LINE THAT MATTERS ═══
 *
 * `created_at` IS the era. Stamp the clone below `LAUNCH_AT` and it lands back in
 * the pre-launch namespace, where the partial unique index refuses the handle its
 * own source row holds. Hence `Math.max(now, LAUNCH_AT)` rather than `now`: the
 * script writes a launch-era row even run early, run against a restored backup, or
 * run on a machine whose clock is wrong.
 *
 * IDEMPOTENT. A product is only cloned when no launch-era row already holds its
 * handle, so a second run writes nothing and a half-finished run finishes. It
 * never edits a pre-launch row and never touches a launch row it did not create.
 *
 * REQUIRES MIGRATION 1340. Run migrations first; `assertSlugNamespace` checks
 * rather than assumes, because the alternative is a wall of 23505s that read like a
 * bug in this file.
 *
 * THE DRIVER IS `pg`, NOT `postgres`. Every read here goes through `res.rows`,
 * which is what the `Db` contract in `server/db/client.ts` and therefore
 * `drizzle-orm/node-postgres` hand back; the other driver resolves a raw execute to
 * the bare row ARRAY, so the same code crashes on a real database while every case
 * in `seed-launch-catalogue.test.ts` stays green against PGlite.
 * `server/db/migrate.ts` is the precedent.
 *
 *   npx tsx --env-file=.env.admin-dev scripts/seed-launch-catalogue.ts --check
 *
 * With `NODE_EXTRA_CA_CERTS=server/db/supabase-root-ca.pem` in the environment: the
 * pooler is signed by a root no OS trust store carries, and without it the connect
 * dies on `SELF_SIGNED_CERT_IN_CHAIN` rather than on anything about this script.
 * `scripts/cf-dev.ts` puts the same file in the same variable for the same reason.
 *
 * `--check` reports and writes nothing. Without it, it writes.
 */
import pg from 'pg';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../server/db/schema';
import type { Db } from '../server/db/client';
import { newCatalogId } from '../server/shop/catalog/mapping';
import { LAUNCH_AT } from '../shared/commerce/era';

const CHECK = process.argv.includes('--check');

/** One product that was copied: the row it came from, the row it became. */
export interface LaunchClone {
  from: string;
  to: string;
  slug: string;
}

export type LaunchSkipReason =
  /** Drafts with no title have no handle to carry across, and nothing a shopper
   *  would miss. Inventing a slug for them is worse than leaving them out. */
  | 'untitled'
  /** In the trash. Restoring somebody's deleted product into the new catalogue is
   *  not what "copy the products across" means. */
  | 'trashed'
  /** Withdrawn on purpose. An archived product was taken out of sale by a
   *  decision, and a seeding script is not the thing that reverses decisions. */
  | 'archived'
  /** Launch already holds this handle — the copy was made by hand, or by the
   *  previous run of this script. */
  | 'launched';

export interface LaunchSkip {
  id: string;
  slug: string | null;
  reason: LaunchSkipReason;
}

export interface SeedResult {
  cloned: LaunchClone[];
  skipped: LaunchSkip[];
}

export interface SeedOptions {
  /** Report the plan without writing it. */
  check?: boolean;
  /** The instant to stamp the clones with. Injectable so the boundary clamp below
   *  can be tested without waiting for a date to pass. */
  now?: number;
}

/**
 * Refuse to run against a database that still has one slug namespace.
 *
 * Checks the live catalog rather than the journal, because what matters is whether
 * THIS database has the indexes — a journal row cannot tell you about a
 * partially-applied migration.
 */
export async function assertSlugNamespace(db: Db): Promise<void> {
  const res = await db.execute(sql`
    SELECT indexname FROM pg_indexes
     WHERE tablename = 'shop_products'
       AND indexname IN ('shop_products_prelaunch_slug_uq', 'shop_products_launch_slug_uq')`);
  if (res.rows.length < 2) {
    throw new Error(
      'shop_products has no per-era slug namespace: apply migration 1340 ' +
        '(npx tsx server/db/migrate.ts) before seeding the launch catalogue.',
    );
  }
}

/**
 * Every pre-launch product, with whether launch already holds its handle.
 *
 * One read for the whole decision so the report and the write cannot disagree
 * about what is in the catalogue, and so a `--check` run answers the same question
 * a real run will.
 */
async function candidates(db: Db): Promise<
  { id: string; slug: string | null; status: string; deleted_at: number | null; twins: number }[]
> {
  const res = await db.execute(sql`
    SELECT p.id, p.slug, p.status, p.deleted_at,
           (SELECT count(*) FROM shop_products l
             WHERE l.slug = p.slug AND l.created_at >= ${LAUNCH_AT}) AS twins
      FROM shop_products p
     WHERE p.created_at < ${LAUNCH_AT}
     ORDER BY p.created_at`);
  return res.rows as {
    id: string;
    slug: string | null;
    status: string;
    deleted_at: number | null;
    twins: number;
  }[];
}

/**
 * Copy one product into the launch era as a bare draft, and give it the revision
 * row that makes it an ordinary product.
 *
 * The `WITH ins ... rev` shape is `createProduct`'s own, deliberately: the
 * repository's rule is that a product and its first revision arrive in one
 * statement, and a clone that skipped the revision row would carry `revision = 1`
 * while showing an empty history — the CAS would then be comparing a base
 * revision against nothing that exists.
 *
 * Copying through `INSERT ... SELECT` rather than by reading the row into JS and
 * writing it back is also deliberate. `description` is jsonb that the Cloudflare
 * driver and postgres.js hand back differently, and `tags`/`image_ids` are
 * `text[]`; a round trip through TypeScript has to get both of those right, and the
 * database gets them right for free.
 */
async function cloneOne(db: Db, from: string, to: string, stamp: number): Promise<boolean> {
  const revId = newCatalogId('prv_');
  const res = await db.execute(sql`
    WITH ins AS (
      INSERT INTO shop_products (id, slug, title, description, description_text, status,
                                 category, tags, cover_image_id, image_ids,
                                 seo_title, seo_description, overview, overview_fallback,
                                 created_at, updated_at, published_at, deleted_at,
                                 author_id, revision)
      SELECT ${to}, p.slug, p.title, p.description, p.description_text, 'draft',
             p.category, p.tags, p.cover_image_id, p.image_ids,
             p.seo_title, p.seo_description, p.overview, p.overview_fallback,
             ${stamp}, ${stamp}, NULL, NULL, p.author_id, 1
        FROM shop_products p
       WHERE p.id = ${from} AND p.created_at < ${LAUNCH_AT}
      RETURNING id, revision, author_id, title, description, status
    ), rev AS (
      INSERT INTO shop_product_revisions (id, product_id, revision, created_at, author_id,
                                          title, description, status, kind, note)
      SELECT ${revId}, ins.id, ins.revision, ${stamp}, ins.author_id,
             ins.title, ins.description, ins.status, 'edit',
             'Copied from the pre-launch catalogue'
        FROM ins
      RETURNING 1
    )
    SELECT count(*) AS c FROM rev`);
  return Number(res.rows[0]!.c) === 1;
}

/**
 * Seed the launch catalogue. Returns what it copied and what it left out, with a
 * reason for every omission — a script that silently skips half the shop is the
 * same as one that fails.
 */
export async function seedLaunchCatalogue(
  db: Db,
  opts: SeedOptions = {},
): Promise<SeedResult> {
  const rows = await candidates(db);
  const cloned: LaunchClone[] = [];
  const skipped: LaunchSkip[] = [];
  /* The floor is the boundary, not the clock: see THE ONE LINE THAT MATTERS above.
     Ascending per product so the newest pre-launch product is also the newest
     launch one, which is what `sort: 'newest'` will then show. */
  const base = Math.max(opts.now ?? Date.now(), LAUNCH_AT);

  for (const [i, row] of rows.entries()) {
    if (row.slug === null) {
      skipped.push({ id: row.id, slug: null, reason: 'untitled' });
      continue;
    }
    if (row.deleted_at !== null) {
      skipped.push({ id: row.id, slug: row.slug, reason: 'trashed' });
      continue;
    }
    if (row.status === 'archived') {
      skipped.push({ id: row.id, slug: row.slug, reason: 'archived' });
      continue;
    }
    if (Number(row.twins) > 0) {
      skipped.push({ id: row.id, slug: row.slug, reason: 'launched' });
      continue;
    }
    if (opts.check) {
      cloned.push({ from: row.id, to: '(not yet)', slug: row.slug });
      continue;
    }

    const to = newCatalogId('prd_');
    /*
     * Re-checking the twin inside the write is not paranoia. The read above and
     * this insert are separate statements, and between them the admin can create
     * the launch-era product by hand — in which case 1340's index refuses this
     * insert with a 23505 and the script stops loudly, rather than minting a
     * suffixed handle beside the real one.
     */
    if (!(await cloneOne(db, row.id, to, base + i))) {
      throw new Error(`${row.id} vanished between the read and the clone`);
    }
    cloned.push({ from: row.id, to, slug: row.slug });
  }

  return { cloned, skipped };
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const pool = new pg.Pool({ connectionString: url, application_name: 'plaspool-seed-launch' });
  const db = drizzle(pool, { schema }) as unknown as Db;

  await assertSlugNamespace(db);
  const { cloned, skipped } = await seedLaunchCatalogue(db, { check: CHECK });

  for (const c of cloned) {
    console.log(`${CHECK ? 'WOULD' : 'CLONE'} ${c.slug}  ${c.from} -> ${c.to}`);
  }
  for (const s of skipped) {
    console.log(`SKIP   ${s.slug ?? '(no slug)'}  ${s.reason}`);
  }

  console.log(
    `\n${cloned.length} product(s) ${CHECK ? 'would be copied' : 'copied'} as launch-era ` +
      `drafts, ${skipped.length} left alone.`,
  );
  if (CHECK) {
    console.log('Dry run — nothing was written. Re-run without --check to seed.');
  } else {
    console.log(
      'Each draft has no variants, no price and no stock: set those in the launch era before\n' +
        'the storefront is switched over, or the shop opens with nothing to buy.',
    );
  }
  await pool.end();
}

if (process.argv[1]?.endsWith('seed-launch-catalogue.ts')) {
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
