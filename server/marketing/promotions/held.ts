import { sql, type SQL } from 'drizzle-orm';

const NOW = sql`(extract(epoch FROM now()) * 1000)::bigint`;

/** False for a post linked to a promotion that is not on, or whose own end has passed. */
export function notHeldByPromotion(link: SQL): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM marketing_promotion_posts l
      JOIN marketing_promotions mp ON mp.id = l.promotion_id
     WHERE ${link}
       AND NOT (mp.status = 'active'
                AND (mp.starts_at IS NULL OR mp.starts_at <= ${NOW})
                AND (mp.ends_at IS NULL OR mp.ends_at > ${NOW})
                AND (l.ends_at IS NULL OR l.ends_at > ${NOW})))`;
}
