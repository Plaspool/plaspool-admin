import { sql } from 'drizzle-orm';
import type { Db } from '../../db/client';
import { normalizeBlobId } from '../../repo/public-projection';

/**
 * Gallery photos uploaded a second time for a variant, swapped for the variant's
 * own copy, so the shop can tell which colour a photo belongs to.
 */
export async function matchVariantPhotos(
  db: Db,
  imageIds: readonly string[],
  variantImageIds: readonly (string | null)[],
): Promise<string[]> {
  const gallery = imageIds.map(normalizeBlobId).filter((id) => id !== '');
  const own = variantImageIds.map((id) => (id ? normalizeBlobId(id) : '')).filter((id) => id !== '');
  if (gallery.length === 0 || own.length === 0) return [...imageIds];
  const res = await db.execute(sql`
    SELECT g.id AS gallery_id, min(v.id) AS variant_image_id
      FROM images g
      JOIN images v ON v.byte_size = g.byte_size AND v.width = g.width AND v.height = g.height
     WHERE g.id = ANY(${sql.param(gallery)}::text[])
       AND v.id = ANY(${sql.param(own)}::text[])
     GROUP BY g.id`);
  const twin = new Map<string, string>(res.rows.map((r) => [String(r.gallery_id), String(r.variant_image_id)] as const));
  return [...new Set(gallery.map((id) => (own.includes(id) ? id : (twin.get(id) ?? id))))];
}
