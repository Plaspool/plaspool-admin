import { sql } from 'drizzle-orm';
import { readCombo } from '../../../shared/commerce/combo';
import { MAX_PROMOTION_CANDIDATES } from '../../../shared/marketing/promotions';
import { inAudience } from '../audiences/membership';
import type { ComboRule } from '../../../shared/commerce/combo';
import type { PromotionCandidate } from '../../../shared/marketing/promotions';
import type { AudienceViewer } from '../audiences/membership';
import type { Db } from '../../db/client';

/** The conditions about the shopper and about past use. The cart's own are judged where it is priced. */
export async function comboFitsShopper(
  db: Db,
  a: { discountId: string; combo: ComboRule; viewer: AudienceViewer },
): Promise<boolean> {
  const { conditions: c } = a.combo;
  const { customerId } = a.viewer;
  const email = a.viewer.email?.trim().toLowerCase() || null;
  const known = customerId !== null || email !== null;
  if (c.signedInOnly && customerId === null) return false;
  if ((c.firstOrderOnly || c.perCustomerLimit !== null) && !known) return false;

  if (c.firstOrderOnly || c.perCustomerLimit !== null || c.budgetMinor !== null) {
    const mine = sql`((${customerId}::text IS NOT NULL AND o.customer_id = ${customerId}::text)
                   OR (${email}::text IS NOT NULL AND lower(btrim(o.email)) = ${email}::text))`;
    const res = await db.execute(sql`
      SELECT ${
        c.firstOrderOnly
          ? sql`EXISTS (SELECT 1 FROM shop_orders o
                         WHERE o.status IN ('paid', 'fulfilled', 'partially_refunded') AND ${mine})`
          : sql`false`
      } AS ordered,
             ${
               c.perCustomerLimit !== null
                 ? sql`(SELECT count(*) FROM marketing_discount_redemptions r
                          JOIN shop_orders o ON o.id = r.order_id
                         WHERE r.discount_id = ${a.discountId} AND ${mine})`
                 : sql`0`
             } AS used,
             ${
               c.budgetMinor !== null
                 ? sql`(SELECT COALESCE(sum(r.amount_minor + COALESCE(r.shipping_waived_minor, 0)), 0)
                          FROM marketing_discount_redemptions r WHERE r.discount_id = ${a.discountId})`
                 : sql`0`
             } AS given`);
    const row = res.rows[0] ?? {};
    if (row.ordered === true) return false;
    if (c.perCustomerLimit !== null && Number(row.used) >= c.perCustomerLimit) return false;
    if (c.budgetMinor !== null && Number(row.given) >= c.budgetMinor) return false;
  }

  return c.audienceId === null || inAudience(db, c.audienceId, { customerId, email });
}

/** Every combined discount this shopper could have without typing anything. */
export async function comboCandidates(
  db: Db,
  a: { viewer: AudienceViewer; currency: string; now: number },
): Promise<PromotionCandidate[]> {
  const res = await db.execute(sql`
    SELECT id, code, currency, combo, apply_mode
      FROM marketing_discount_codes
     WHERE kind = 'combo'
       AND apply_mode IN ('auto', 'choice')
       AND promotion_id IS NULL
       AND status = 'active'
       AND (starts_at IS NULL OR starts_at <= ${a.now})
       AND (ends_at IS NULL OR ends_at > ${a.now})
       AND currency = ${a.currency}
       AND (max_redemptions IS NULL OR redeemed_count < max_redemptions)
     ORDER BY created_at DESC, id
     LIMIT ${MAX_PROMOTION_CANDIDATES}`);
  const judged = await Promise.all(
    res.rows.map(async (raw): Promise<PromotionCandidate | null> => {
      const combo = readCombo(raw.combo);
      const discountId = String(raw.id);
      if (!combo || !(await comboFitsShopper(db, { discountId, combo, viewer: a.viewer }))) return null;
      const code = String(raw.code);
      return {
        promotionId: discountId,
        promotionKey: code.toLowerCase(),
        purpose: 'campaign',
        discountId,
        code,
        discount: { code, label: combo.label, kind: 'combo', currency: String(raw.currency), combo },
        ...(raw.apply_mode === 'choice' ? { optional: true } : {}),
      };
    }),
  );
  return judged.filter((c): c is PromotionCandidate => c !== null);
}
