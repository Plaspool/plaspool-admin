import { sql } from 'drizzle-orm';
import { toEpochMsOrNull } from '../../db/client';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { SHOP_POSTS } from '../../../shared/marketing/launch';
import { deriveBannerStatus } from '../../../shared/marketing/banners';
import { audienceReach, promotionReach } from '../audiences/membership';
import { listBanners } from '../banners/repo';
import { notHeldByPromotion } from './held';
import { getPromotion } from './repo';
import type { Db } from '../../db/client';
import type { LaunchPost, PromotionLaunch } from '../../../shared/marketing/launch';

export async function linkedPosts(db: Db, promotionId: string): Promise<LaunchPost[]> {
  const res = await db.execute(sql`
    SELECT l.ref, l.ends_at, p.slug, p.title, p.status, p.deleted_at
      FROM marketing_promotion_posts l
      LEFT JOIN posts p ON l.ref IN (p.id::text, p.slug)
     WHERE l.promotion_id = ${promotionId}
     ORDER BY l.created_at, l.ref`);
  return res.rows.map((row) => {
    const ref = String(row.ref);
    const shipped = SHOP_POSTS.find((post) => post.slug === ref);
    const inAdmin = row.title != null;
    return {
      ref,
      slug: row.slug == null ? (shipped?.slug ?? null) : String(row.slug),
      title: inAdmin ? String(row.title) || 'Untitled post' : (shipped?.title ?? 'Post not found'),
      status: inAdmin
        ? row.deleted_at != null
          ? 'trash'
          : (row.status as LaunchPost['status'])
        : shipped
          ? 'published'
          : 'missing',
      endsAt: toEpochMsOrNull(row.ends_at),
    };
  });
}

export async function promotionLaunch(db: Db, id: string): Promise<PromotionLaunch> {
  const promotion = await getPromotion(db, id);
  if (!promotion) throw new NotFoundError(id);
  const now = Date.now();
  const [banners, posts, reach, sizes, named] = await Promise.all([
    listBanners(db),
    linkedPosts(db, id),
    promotionReach(db, id),
    audienceReach(db),
    db.execute(sql`SELECT id, name, kind FROM marketing_audiences`),
  ]);
  const audiences = new Map(named.rows.map((row) => [String(row.id), row]));
  return {
    promotionId: id,
    open:
      promotion.status === 'active' &&
      (promotion.startsAt === null || promotion.startsAt <= now) &&
      (promotion.endsAt === null || promotion.endsAt > now),
    members: promotion.memberCount,
    reach,
    everyone: promotion.audienceId !== null && audiences.get(promotion.audienceId)?.kind === 'everyone',
    banners: banners
      .filter((b) => b.promotionId === id && b.status !== 'archived')
      .map((b) => {
        const audience = b.audienceId === null ? null : audiences.get(b.audienceId);
        const open = b.audienceId === null || audience?.kind === 'everyone';
        return {
          id: b.id,
          title: b.title,
          placement: b.placement,
          status: b.status,
          state: deriveBannerStatus(b, now),
          startsAt: b.startsAt,
          endsAt: b.endsAt,
          imageId: b.imageId,
          audienceName: audience ? String(audience.name) : null,
          reach: open ? null : (sizes.audiences[b.audienceId as string] ?? 0),
          revision: b.revision,
        };
      }),
    posts,
  };
}

export async function linkPost(
  db: Db,
  input: { promotionId: string; ref: string; endsAt: number | null; actorId: string; now: number },
): Promise<void> {
  const promotion = await getPromotion(db, input.promotionId);
  if (!promotion) throw new NotFoundError(input.promotionId);
  if (input.endsAt !== null && promotion.endsAt !== null && input.endsAt > promotion.endsAt) {
    throw new BadRequestError('endsAfterPromotion');
  }
  const res = await db.execute(sql`
    INSERT INTO marketing_promotion_posts (ref, promotion_id, ends_at, created_at, created_by)
    VALUES (${input.ref}, ${input.promotionId}, ${input.endsAt}, ${input.now}, ${input.actorId}::uuid)
    ON CONFLICT (ref) DO UPDATE SET ends_at = EXCLUDED.ends_at
      WHERE marketing_promotion_posts.promotion_id = EXCLUDED.promotion_id
    RETURNING ref`);
  if (res.rows.length === 0) throw new BadRequestError('postInAnotherPromotion');
}

export async function unlinkPost(db: Db, promotionId: string, ref: string): Promise<void> {
  await db.execute(sql`
    DELETE FROM marketing_promotion_posts WHERE ref = ${ref} AND promotion_id = ${promotionId}`);
}

/** Posts in the shop's own code that a promotion is holding back right now. */
export async function heldShopPosts(db: Db): Promise<string[]> {
  const res = await db.execute(sql`
    SELECT s.slug FROM (VALUES ${sql.join(
      SHOP_POSTS.map((post) => sql`(${post.slug}::text)`),
      sql`, `,
    )}) AS s(slug)
     WHERE NOT (${notHeldByPromotion(sql`l.ref = s.slug`)})`);
  return res.rows.map((row) => String(row.slug));
}
