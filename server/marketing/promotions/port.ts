import { sql } from 'drizzle-orm';
import { MAX_PROMOTION_CANDIDATES } from '../../../shared/marketing/promotions';
import { affiliateCandidates, friendCandidates } from '../affiliates/repo';
import { comboCandidates } from '../discounts/combo';
import { codeTextList, discountRule } from '../discounts/port';
import { audienceMatch } from '../audiences/membership';
import type { Db } from '../../db/client';
import type { AudienceViewer } from '../audiences/membership';
import type { PromotionCandidate, PromotionPort } from '../../../shared/marketing/promotions';
import type { CodeRow } from '../discounts/port';
import type { PromotionPurpose } from '../schema';

/**
 * `PromotionPort`, implemented — the marketing half of the automatic-offer seam.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ONE READ, FOUR TABLES, NO ARITHMETIC. The question is "which of the offers this
 * person is covered by are live right now", and covered by means EITHER holding an
 * approved grant on the programme OR falling inside the bucket it is aimed at
 * (migration 1500). The answer is a list of `CodeDiscount`s identical to the ones a
 * typed code produces. `priceCart()` then prices each through the pure totals engine
 * and keeps the cheapest, because "largest" is a statement about a cart and this
 * subsystem is not allowed to look at one — `discounts/port.ts` states the rule and
 * the header of `shared/marketing/promotions.ts` explains what complying with it
 * costs, which is exactly this file and nothing more.
 *
 * THE GRANT AND THE AUDIENCE ARE ALTERNATIVES, NEVER OVERRIDES. An aimed programme
 * does not retire its member list and a member list does not narrow an aimed
 * programme, because the two answer different questions — "did we promise this person"
 * and "who is this campaign for" — and a shop that made both true for one customer
 * must not have to pick which half it believes. `audienceMatch` is reached through
 * `audiences/membership.ts` rather than restated here, so a bucket means the same
 * thing to a banner, a popup and a checkout.
 *
 * WHY THE PROMOTION'S OWN WINDOW IS JUDGED HERE AND NOT ONLY THE CODE'S. A grant is
 * permission and the code is a price, and either can be withdrawn independently: an
 * archived campaign must stop honouring its members' discounts even if somebody left
 * the code active, and a code switched off must stop the offer even while the
 * programme is still "active" in the list. `marketing_discount_codes_auto_link_ck`
 * pairs them; this predicate is what makes the pairing true at checkout.
 *
 * `apply_mode = 'auto'` IS THE GATE THAT MAKES THE WHOLE DESIGN SAFE. An automatic
 * offer cannot be typed (`discounts/port.ts#refuse`), so the only route to it is a
 * grant row an admin or a policy wrote. Removing that one word from the WHERE clause
 * below would turn every seeded template into a public discount code.
 *
 * NO IDENTITY IS INVENTED. `email` is what the cart holds, and a signed-in shopper
 * whose cart predates the contact step has only a `customer_id` — so the address is
 * looked up rather than required, because "you must type your email before your
 * educator price appears" is a real support burden and not a safety property.
 * ════════════════════════════════════════════════════════════════════════════
 */

export function promotionPort(db: Db): PromotionPort {
  return {
    async resolve({ cartId, email, customerId, currency, now }) {
      let address = email === null ? null : email.trim().toLowerCase();
      if (address === null && customerId !== null) {
        const res = await db.execute(sql`
          SELECT email FROM shop_customers WHERE id = ${customerId}`);
        const raw = res.rows[0]?.email;
        address = raw == null ? null : String(raw).trim().toLowerCase();
      }
      /* An account alone is an identity now. Before aimed programmes, a shopper with
         no address anywhere could not be matched by anything, so the early return
         covered both halves; `signed_in` is judged from the account, and refusing it
         because the cart predates the contact step would be the support burden this
         file's header already rules out. */
      const combos = (
        await Promise.all([
          affiliateCandidates(db, { customerId, currency, now }),
          cartId ? friendCandidates(db, { cartId, currency, now }) : [],
          comboCandidates(db, { viewer: { customerId, email: address }, currency, now }),
        ])
      ).flat();
      if (address === null && customerId === null) {
        return combos.length > 0 ? { ok: true, candidates: combos } : { ok: false, reason: 'no_identity' };
      }

      const viewer: AudienceViewer = { customerId, email: address };
      /* A missing address matches no grant, and `= ''` says so without leaning on
         three-valued logic in a predicate that also carries an OR. */
      const holder = address ?? '';

      const res = await db.execute(sql`
        SELECT p.id AS promotion_id, p.key AS promotion_key, p.purpose,
               d.id AS discount_id, d.code, d.kind, d.percent_bps, d.amount_minor,
               d.currency, d.shipping_cap_minor, d.status, d.apply_mode,
               d.scope_categories, d.scope_tags,
               d.starts_at, d.ends_at, d.max_redemptions, d.redeemed_count
          FROM marketing_promotions p
          JOIN marketing_discount_codes d ON d.id = p.discount_code_id
         WHERE p.status = 'active'
           AND (p.starts_at IS NULL OR p.starts_at <= ${now})
           AND (p.ends_at IS NULL OR p.ends_at > ${now})
           AND (
                 EXISTS (SELECT 1 FROM marketing_promotion_grants g
                          WHERE g.promotion_id = p.id
                            AND g.customer_email = ${holder}
                            AND g.status = 'approved')
                 OR ${audienceMatch(sql`p.audience_id`, viewer)}
               )
           AND d.apply_mode = 'auto'
           AND d.kind <> 'combo'
           AND d.status = 'active'
           AND (d.starts_at IS NULL OR d.starts_at <= ${now})
           AND (d.ends_at IS NULL OR d.ends_at > ${now})
           AND (d.currency IS NULL OR d.currency = ${currency})
           AND (d.max_redemptions IS NULL OR d.redeemed_count < d.max_redemptions)
         ORDER BY p.key
         LIMIT ${MAX_PROMOTION_CANDIDATES}`);

      if (res.rows.length === 0) {
        if (combos.length > 0) return { ok: true, candidates: combos };
        /* Two different truths, and the operator debugging "why didn't she get the
           educator rate" needs them told apart: nothing covers this person at all, or
           something does but carries no priceable automatic code (a credit-only
           affiliate join, or a code switched off, which is normal). The probe asks the
           coverage half of the predicate above and nothing else, so an aimed programme
           answers it exactly as a granted one does. */
        const covered = await db.execute(sql`
          SELECT 1 FROM marketing_promotions p
           WHERE p.status = 'active'
             AND (p.starts_at IS NULL OR p.starts_at <= ${now})
             AND (p.ends_at IS NULL OR p.ends_at > ${now})
             AND (
                   EXISTS (SELECT 1 FROM marketing_promotion_grants g
                            WHERE g.promotion_id = p.id
                              AND g.customer_email = ${holder}
                              AND g.status = 'approved')
                   OR ${audienceMatch(sql`p.audience_id`, viewer)}
                 )
           LIMIT 1`);
        return { ok: false, reason: covered.rows.length === 0 ? 'no_grant' : 'no_offer' };
      }

      const candidates: PromotionCandidate[] = res.rows.map((raw) => {
        const row: CodeRow = {
          id: String(raw.discount_id),
          code: String(raw.code),
          kind: raw.kind as CodeRow['kind'],
          percentBps: raw.percent_bps == null ? null : Number(raw.percent_bps),
          amountMinor: raw.amount_minor == null ? null : Number(raw.amount_minor),
          currency: raw.currency == null ? null : String(raw.currency),
          shippingCapMinor:
            raw.shipping_cap_minor == null ? null : Number(raw.shipping_cap_minor),
          status: String(raw.status),
          applyMode: String(raw.apply_mode),
          /* Read here as well, or an educator rate scoped to one category would
             silently become a store-wide one — the promotion resolves through the
             same `discountRule` a typed code does, so it inherits the scope and has
             to supply the columns the same way (migration 1480). */
          scopeCategories: codeTextList(raw.scope_categories),
          scopeTags: codeTextList(raw.scope_tags),
          /* `Number`, never a bare comparison: `bigint` comes back as a STRING from
             the Neon driver and PGlite is configured to imitate it, so the window
             test below would be a string comparison and a campaign would open on the
             wrong day. The same trap `discounts/port.ts` calls out on these columns. */
          startsAt: raw.starts_at == null ? null : Number(raw.starts_at),
          endsAt: raw.ends_at == null ? null : Number(raw.ends_at),
          maxRedemptions: raw.max_redemptions == null ? null : Number(raw.max_redemptions),
          redeemedCount: Number(raw.redeemed_count),
        };
        return {
          promotionId: String(raw.promotion_id),
          promotionKey: String(raw.promotion_key),
          purpose: raw.purpose as PromotionPurpose,
          discountId: row.id,
          code: row.code,
          discount: discountRule(row, currency),
        };
      });

      return { ok: true, candidates: [...candidates, ...combos] };
    },
  };
}
