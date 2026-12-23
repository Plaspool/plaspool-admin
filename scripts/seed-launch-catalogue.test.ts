/**
 * Seeding the launch catalogue: what the shop opens WITH, as opposed to what it
 * opened ON.
 *
 * ═══ WHAT THIS SUITE IS REALLY GUARDING ═══
 *
 * The era feature reads pre-launch and launch as two catalogues. Until something
 * writes the launch half, that half is empty, and an operator who flips the
 * switcher (or the store, by flipping `PUBLIC_ERA`) sees a shop with no products.
 * This script is the difference between "we launched" and "we launched onto an
 * empty shelf".
 *
 * The interesting failure is not a crash, it is a clone that carries commerce.
 * A copy that kept its price and its stock would go live selling pre-launch
 * numbers to real customers, having never been checked — which is the one thing
 * the user's brief ruled out twice ("no stock backorderable disabled no pricing
 * information set nothing nothing"). So the assertions below are as much about
 * what is NOT copied as about what is.
 *
 * Every case runs against a real migrated PGlite, so the partial unique indexes
 * from 1340 are live: a clone that tried to take a handle already held in its own
 * era would fail in the database rather than in an opinion here.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { freshDb, type TestCtx } from '../server/test/harness';
import { atClock } from '../server/test/era';
import { countRevisions, seedSellable, seedProduct } from '../server/shop/catalog/test/catalog-harness';
import { archiveProduct, publishProduct, trashProduct } from '../server/shop/catalog/products';
import { LAUNCH_AT } from '../shared/commerce/era';
import { assertSlugNamespace, seedLaunchCatalogue } from './seed-launch-catalogue';

let ctx: TestCtx;
const actor = () => ctx.users.owner;

beforeAll(async () => {
  ctx = await freshDb();
});

afterAll(async () => {
  vi.useRealTimers();
  await ctx?.close();
});

/** Read one handle inside one era, straight out of the table. */
async function row(slug: string, era: 'prelaunch' | 'launch') {
  const bound = era === 'launch' ? sql`>= ${LAUNCH_AT}` : sql`< ${LAUNCH_AT}`;
  const res = await ctx.db.execute(sql`
    SELECT id, slug, title, status, category, created_at, published_at, deleted_at,
           overview, seo_title, box_mode, bulk_discount_enabled
      FROM shop_products
     WHERE slug = ${slug} AND created_at ${bound}`);
  return res.rows[0] ?? null;
}

async function count(query: ReturnType<typeof sql>): Promise<number> {
  const res = await ctx.db.execute(query);
  return Number(res.rows[0]!.c);
}

const variantCount = (productId: string) =>
  count(sql`SELECT count(*) AS c FROM shop_variants WHERE product_id = ${productId}`);
const priceCount = (productId: string) =>
  count(sql`
    SELECT count(*) AS c FROM shop_prices p
      JOIN shop_variants v ON v.id = p.variant_id
     WHERE v.product_id = ${productId}`);
const bulkTierCount = (productId: string) =>
  count(sql`SELECT count(*) AS c FROM shop_bulk_tiers WHERE product_id = ${productId}`);

describe('the clone', () => {
  it('copies a stocked pre-launch product as a bare launch draft', async () => {
    const { product } = await atClock(LAUNCH_AT - 60_000, () =>
      seedSellable(ctx.db, actor(), { title: 'Petg 1kg Clear', onHand: 40, amount: 4500 }),
    );

    const result = await seedLaunchCatalogue(ctx.db);
    const pair = result.cloned.find((c) => c.from === product.id);
    expect(pair, `nothing was cloned for ${product.slug}`).toBeTruthy();

    const clone = await row(product.slug!, 'launch');
    expect(clone).toBeTruthy();
    expect(clone!.id).toBe(pair!.to);
    expect(clone!.id).not.toBe(product.id);

    /* Merchandising survives — the point of cloning rather than starting over. */
    expect(clone!.title).toBe('Petg 1kg Clear');
    expect(clone!.slug).toBe(product.slug);
    expect(clone!.category).toBe(product.category);

    /* Commerce does not. This is the brief. */
    expect(clone!.status).toBe('draft');
    expect(clone!.published_at).toBeNull();
    expect(await variantCount(clone!.id)).toBe(0);
    expect(await priceCount(clone!.id)).toBe(0);
    expect(await bulkTierCount(clone!.id)).toBe(0);
    expect(clone!.box_mode).toBeNull();

    /* And the original is left exactly as it was, still selling. */
    expect(await row(product.slug!, 'prelaunch')).toMatchObject({
      id: product.id,
      status: 'active',
    });
    expect(await variantCount(product.id)).toBe(1);
  });

  it('gives the draft a first revision, so it is an ordinary editable product', async () => {
    const product = await atClock(LAUNCH_AT - 50_000, () =>
      seedProduct(ctx.db, actor(), { title: 'Pla 500g Red' }),
    );
    const pair = (await seedLaunchCatalogue(ctx.db)).cloned.find((c) => c.from === product.id)!;

    /*
     * `revision` and `shop_product_revisions` are the CAS: the editor's save
     * compares its base revision against the column, and the history panel reads
     * the rows. A clone with a revision of 1 and no row behind it is a product
     * whose first save conflicts with nothing that exists, and whose history
     * starts blank while its column says otherwise.
     */
    const clone = await row(product.slug!, 'launch');
    const revs = await ctx.db.execute(sql`
      SELECT revision, kind, status, title FROM shop_product_revisions
       WHERE product_id = ${clone!.id} ORDER BY revision`);
    expect(revs.rows).toHaveLength(1);
    expect(revs.rows[0]).toMatchObject({ revision: 1, kind: 'edit', title: 'Pla 500g Red' });
    expect(await countRevisions(ctx.db, clone!.id)).toBe(1);
  });
});

describe('what the clone refuses to do', () => {
  it('runs twice without inventing a second copy', async () => {
    await atClock(LAUNCH_AT - 40_000, () =>
      seedProduct(ctx.db, actor(), { title: 'Repeat Spool' }),
    );
    const first = await seedLaunchCatalogue(ctx.db);
    const before = await count(sql`SELECT count(*) AS c FROM shop_products`);

    const second = await seedLaunchCatalogue(ctx.db);
    const after = await count(sql`SELECT count(*) AS c FROM shop_products`);

    expect(second.cloned).toHaveLength(0);
    expect(after).toBe(before);
    expect(first.cloned.length).toBeGreaterThan(0);
  });

  it('leaves a handle alone when launch already holds it', async () => {
    const pre = await atClock(LAUNCH_AT - 30_000, () =>
      seedProduct(ctx.db, actor(), { title: 'Hand Made Twin' }),
    );
    /* Somebody already built the launch-era version by hand. */
    const hand = await atClock(LAUNCH_AT + 1000, () =>
      seedProduct(ctx.db, actor(), { title: 'Hand Made Twin' }),
    );
    expect(hand.slug).toBe(pre.slug);

    const result = await seedLaunchCatalogue(ctx.db);
    expect(result.cloned.some((c) => c.from === pre.id)).toBe(false);
    const skip = result.skipped.find((s) => s.id === pre.id);
    expect(skip?.reason).toBe('launched');

    /* The decisive half: it did not mint `hand-made-twin-2` beside the real one. */
    expect(
      await count(sql`
        SELECT count(*) AS c FROM shop_products
         WHERE slug = ${pre.slug} AND created_at >= ${LAUNCH_AT}`),
    ).toBe(1);
  });

  it('does not resurrect a withdrawn or deleted product', async () => {
    const archived = await atClock(LAUNCH_AT - 20_000, async () => {
      const created = await seedProduct(ctx.db, actor(), { title: 'Dropped Line' });
      return archiveProduct(ctx.db, created.id, actor());
    });
    const trashed = await atClock(LAUNCH_AT - 20_000, async () => {
      const created = await seedProduct(ctx.db, actor(), { title: 'Deleted Line' });
      return publishProduct(ctx.db, created.id, actor()).then(() =>
        trashProduct(ctx.db, created.id, actor()),
      );
    });

    const result = await seedLaunchCatalogue(ctx.db);
    expect(result.cloned.some((c) => c.from === archived.id)).toBe(false);
    expect(result.cloned.some((c) => c.from === trashed.id)).toBe(false);
    expect(result.skipped.find((s) => s.id === archived.id)?.reason).toBe('archived');
    expect(result.skipped.find((s) => s.id === trashed.id)?.reason).toBe('trashed');
    expect(await row(archived.slug!, 'launch')).toBeNull();
    expect(await row(trashed.slug!, 'launch')).toBeNull();
  });

  it('reports `--check` without writing anything', async () => {
    const product = await atClock(LAUNCH_AT - 10_000, () =>
      seedProduct(ctx.db, actor(), { title: 'Dry Run Spool' }),
    );
    const before = await count(sql`SELECT count(*) AS c FROM shop_products`);

    const planned = await seedLaunchCatalogue(ctx.db, { check: true });
    expect(planned.cloned.some((c) => c.from === product.id)).toBe(true);
    expect(await count(sql`SELECT count(*) AS c FROM shop_products`)).toBe(before);
    expect(await row(product.slug!, 'launch')).toBeNull();
  });
});

describe('the stamp', () => {
  it('lands in the launch era even when the clock has not crossed the boundary', async () => {
    /*
     * The one genuinely dangerous line in this script. The clone's `created_at` IS
     * its era: stamp it before `LAUNCH_AT` and the copy lands back in the
     * pre-launch namespace, where 1340's partial unique index refuses its own
     * source row's handle — a raw 23505 from a script whose whole job is to
     * cannot happen if the script is ever run early, against a restored backup, or
     * with a skewed clock.
     */
    await atClock(LAUNCH_AT - 5_000, async () => {
      const product = await seedProduct(ctx.db, actor(), { title: 'Early Run Spool' });
      await seedLaunchCatalogue(ctx.db, { now: Date.now() });
      const clone = await row(product.slug!, 'launch');
      expect(clone, 'the clone did not land in the launch era').toBeTruthy();
      expect(Number(clone!.created_at)).toBeGreaterThanOrEqual(LAUNCH_AT);
    });
  });
});

describe('assertSlugNamespace', () => {
  it('names migration 1340 when the era indexes are missing', async () => {
    /*
     * Without 1340 applied, `slug` is still UNIQUE across the table and every
     * clone dies on a 23505 that reads like a bug in this script. The preflight
     * turns that into a sentence about deploy order instead.
     */
    await ctx.db.execute(sql`DROP INDEX IF EXISTS shop_products_launch_slug_uq`);
    await expect(assertSlugNamespace(ctx.db)).rejects.toThrow(/1340/);
    /*
     * Rebuilt with the boundary inlined, because a utility statement cannot bind a
     * parameter: `WHERE created_at >= $1` inside a CREATE UNIQUE INDEX reaches
     * Postgres as a prepared statement and comes back as 08P01 rather than an
     * index. 1340 has the same restriction, which is why the migration spells the
     * number out.
     */
    await ctx.db.execute(sql.raw(
      `CREATE UNIQUE INDEX shop_products_launch_slug_uq ON shop_products (slug)` +
        ` WHERE created_at >= ${LAUNCH_AT}`,
    ));
    await expect(assertSlugNamespace(ctx.db)).resolves.toBeUndefined();
  });
});

describe('the handle the script opens', () => {
  it('comes from server/db/client rather than a private postgres-js drizzle', () => {
    /*
     * Measured, not theorised. The first run of this script against the staging
     * database stopped in `assertSlugNamespace` with
     * `TypeError: Cannot read properties of undefined (reading 'length')` — because
     * on the postgres-js driver `db.execute(sql`…`)` resolves to the result ARRAY,
     * while the `Db` contract in `server/db/client.ts` promises an object with
     * `rows`. PGlite hands back `rows` as well, which is why every case above is
     * green while the script cannot survive contact with a real shop: the suite
     * tests the functions, and only `main()` chooses the driver.
     *
     * So the guard has to read the source. `server/db/migrate.ts` is the closest
     * precedent — pg plus `drizzle-orm/node-postgres`, the same driver the Worker
     * runs on and the shape `client.test.ts` pins — and a pool that is never closed
     * leaves the command printing its report and then hanging on an open socket.
     */
    const source = readFileSync(
      new URL('./seed-launch-catalogue.ts', import.meta.url),
      'utf8',
    );
    expect(source).toMatch(/drizzle-orm\/node-postgres/);
    expect(source).toMatch(/pool\.end\(\)/);
    expect(source).not.toMatch(/postgres-js/);
    expect(source).not.toMatch(/from 'postgres'/);
  });
});
