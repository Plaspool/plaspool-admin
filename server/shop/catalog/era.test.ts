import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { freshDb } from '../../test/harness';
import type { TestCtx } from '../../test/harness';
import { atClock, moveProductEra } from '../../test/era';
import { LAUNCH_AT } from '../../../shared/commerce/era';
import { createProduct, getActiveProductBySlug, publishProduct } from './products';
import { isProductSlugCollision } from './slug';
import { listProducts } from './query';
import type { Product } from './types';

/**
 * The launch era as Catalog sees it: which products a read returns, and whether
 * two eras may hold the same handle.
 *
 * The second question is the one that needed a migration. `slug` was UNIQUE
 * across the whole table, so a launch-era copy of `pla-1kg` could only ever have
 * been minted `pla-1kg-2` — and at go-live, when the pre-launch rows stop being
 * served, the shop would open on suffixed URLs for objects that had always been
 * the only thing at those addresses.
 */

let ctx: TestCtx;
const actor = () => ctx.users.owner;

beforeAll(async () => {
  ctx = await freshDb();
});

afterAll(async () => {
  vi.useRealTimers();
  await ctx?.close();
});

async function titles(era: 'prelaunch' | 'launch'): Promise<string[]> {
  const page = await listProducts(ctx.db, { sort: 'newest', includeUnpublished: true, era });
  return page.items.map((p) => p.title);
}

describe('listProducts era scoping', () => {
  it('leaves an ordinary write on the pre-launch side', async () => {
    /*
     * Not a test of Catalog — a test of the harness, and the only thing standing
     * between "someone edits `server/test/era.ts`" and two hundred suites that
     * fail for a reason no reader will guess. A write at the wall clock must be
     * pre-launch, because that is the era every existing suite in this repository
     * is silently about.
     */
    const plain = await createProduct(ctx.db, actor(), { title: 'Plain Clock Tee' });
    expect(await titles('prelaunch')).toContain(plain.title);
    expect(await titles('launch')).not.toContain(plain.title);
  });

  it('lists a pre-boundary product under pre-launch only', async () => {
    /*
     * Parked before the boundary rather than created at the wall clock, because
     * the boundary is TODAY: a product made by this suite right now is already a
     * launch product, which is the intended behaviour and not what this
     * assertion is about.
     */
    const product = await atClock(LAUNCH_AT - 60_000, () =>
      createProduct(ctx.db, actor(), { title: 'Before Tee' }),
    );
    expect(await titles('prelaunch')).toContain(product.title);
    expect(await titles('launch')).not.toContain(product.title);
  });

  it('lists a product stamped at the boundary under launch only', async () => {
    const product = await createProduct(ctx.db, actor(), { title: 'After Tee' });
    await moveProductEra(ctx.db, product.id, LAUNCH_AT);
    expect(await titles('launch')).toContain(product.title);
    expect(await titles('prelaunch')).not.toContain(product.title);
  });

  it('defaults to pre-launch when the caller says nothing', async () => {
    /*
     * The default is load-bearing for every caller left untouched — a cron, a
     * script, a suite. If it were "no bound", each of those would quietly start
     * mixing two catalogues the day the first launch product is written.
     */
    const page = await listProducts(ctx.db, { sort: 'newest', includeUnpublished: true });
    expect(page.items.map((p) => p.title)).not.toContain('After Tee');
  });

  it('counts the era it lists rather than the whole catalogue', async () => {
    /*
     * The products screen shows this number beside the list to size an export.
     * A COUNT built outside `filters()` would report every product in the
     * database next to a launch-era page, and say nothing louder about it.
     */
    for (const era of ['prelaunch', 'launch'] as const) {
      const page = await listProducts(ctx.db, {
        sort: 'newest',
        includeUnpublished: true,
        withTotal: true,
        era,
      });
      expect(page.total).toBe(page.items.length);
    }
  });
});

describe('getActiveProductBySlug era scoping', () => {
  let pre: Product;
  let post: Product;

  beforeAll(async () => {
    pre = await atClock(LAUNCH_AT - 60_000, async () => {
      const created = await createProduct(ctx.db, actor(), {
        title: 'Same Handle',
        slug: 'same-handle',
      });
      return publishProduct(ctx.db, created.id, actor());
    });
    post = await atClock(LAUNCH_AT + 1000, async () => {
      const created = await createProduct(ctx.db, actor(), {
        title: 'Same Handle',
        slug: 'same-handle',
      });
      return publishProduct(ctx.db, created.id, actor());
    });
  });

  it('resolves one handle per era, to that era\'s row', async () => {
    const preRead = await getActiveProductBySlug(ctx.db, 'same-handle', 'prelaunch');
    const postRead = await getActiveProductBySlug(ctx.db, 'same-handle', 'launch');
    expect(preRead?.id).toBe(pre.id);
    expect(postRead?.id).toBe(post.id);
  });

  it('still refuses a draft, in either era', async () => {
    const draft = await atClock(LAUNCH_AT + 2000, () =>
      createProduct(ctx.db, actor(), { title: 'Unpublished Handle', slug: 'unpublished-handle' }),
    );
    expect(draft.status).toBe('draft');
    expect(await getActiveProductBySlug(ctx.db, 'unpublished-handle', 'launch')).toBeNull();
  });
});

describe('slug allocation across eras', () => {
  it('lets a launch product take the handle its pre-launch twin holds', async () => {
    const before = await atClock(LAUNCH_AT - 60_000, () =>
      createProduct(ctx.db, actor(), { title: 'Ream Of A4' }),
    );
    expect(before.slug).toBe('ream-of-a4');

    const after = await atClock(LAUNCH_AT + 60_000, () =>
      createProduct(ctx.db, actor(), { title: 'Ream Of A4' }),
    );
    expect(after.slug).toBe('ream-of-a4');
    expect(after.id).not.toBe(before.id);
  });

  it('still refuses to reuse a handle inside its own era', async () => {
    const pair = await atClock(LAUNCH_AT + 120_000, async () => {
      const first = await createProduct(ctx.db, actor(), { title: 'Spool Of Petg' });
      const second = await createProduct(ctx.db, actor(), { title: 'Spool Of Petg' });
      return [first.slug, second.slug];
    });
    expect(pair).toEqual(['spool-of-petg', 'spool-of-petg-2']);
  });

  it('reports a within-era collision under a name the retry recognises', async () => {
    /*
     * `withSlugRetry` identifies a slug collision by CONSTRAINT NAME and re-rolls
     * the ladder; anything else rethrows and the route answers 500. Splitting the
     * unique index in two changes the name Postgres reports, so the mapper has to
     * know both halves — and the only way to know that is to ask the database what
     * it calls the thing, rather than what the migration named it.
     */
    const held = await atClock(LAUNCH_AT + 180_000, () =>
      createProduct(ctx.db, actor(), { title: 'Collision Tee' }),
    );
    const err = await atClock(LAUNCH_AT + 180_000, () => handInsert('prd_hand_dupe', held.slug!));
    expect(err, 'the database let two launch-era products share a handle').toBeTruthy();
    expect(isProductSlugCollision(err), `unmapped collision: ${String(err)}`).toBe(true);
  });

  it('permits the same handle in the other era at the database level', async () => {
    // The ladder is an optimisation; the index is the authority. This is the
    // assertion that the migration did the thing it was written to do.
    const held = await atClock(LAUNCH_AT - 60_000, () =>
      createProduct(ctx.db, actor(), { title: 'Cross Tee' }),
    );
    const err = await atClock(LAUNCH_AT + 240_000, () =>
      handInsert('prd_cross_era', held.slug!),
    );
    expect(err, `the index still refuses a cross-era handle: ${String(err)}`).toBeNull();
  });
});

describe('the boundary the database knows about', () => {
  it('is the same number shared/commerce/era.ts exports', () => {
    /*
     * An index predicate cannot read a constant, so 1340 hard-codes the boundary
     * and this file is the only thing holding the two together. Get it wrong in
     * either place and the mismatch is invisible in the way the worst bugs are:
     * the allocator and the index disagree about one millisecond's worth of rows,
     * and a product created exactly then gets a suffixed slug or a 500 depending
     * on which half loses.
     */
    const ddl = readFileSync('server/db/migrations/1340_era_product_slugs.sql', 'utf8');
    const literals = [...ddl.matchAll(/WHERE "created_at" (?:<|>=) (\d+)/g)].map((m) => m[1]);
    expect(literals, 'the migration should carry the boundary twice').toEqual([
      String(LAUNCH_AT),
      String(LAUNCH_AT),
    ]);
  });
});

/** A write that bypasses the ladder entirely, so the index itself answers. */
function handInsert(id: string, slug: string): Promise<unknown> {
  return ctx.db
    .execute(sql`
      INSERT INTO shop_products (id, slug, title, description, description_text, status,
                                 category, created_at, updated_at, author_id, revision)
      VALUES (${id}, ${slug}, 'Hand written', '{"type":"doc"}'::jsonb, '', 'draft', '',
              ${Date.now()}, ${Date.now()}, ${actor().id}, 1)`)
    .then(
      () => null,
      (caught: unknown) => caught,
    );
}
