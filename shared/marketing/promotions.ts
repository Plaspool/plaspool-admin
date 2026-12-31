import type { CodeDiscount } from '../commerce/ports';

/**
 * The automatic-promotion seam (spec 2026-12-24 §5) — marketing's third port into
 * the shop, and the twin of `discounts.ts` next door.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * WHY A PORT AND NOT AN IMPORT — the same argument `discounts.ts` opens with, and
 * it is not a ritual here. `server/marketing/promotions/repo.ts` owns the grant
 * and promotion tables; `server/shop/cart/checkout/repo.ts` owns what a cart costs.
 * One import between them would make the two subsystems one file with a directory
 * boundary in the middle of it, which is the coupling spec D9 exists to prevent.
 * `server/index.ts` is the only file allowed to know both halves.
 *
 * THE LOAD-BEARING IDEA, stated here because it is what the whole feature costs:
 * **an automatic promotion is a discount code the server resolves instead of the
 * shopper typing.** Everything downstream of `discount` below is already built —
 * `computeTotals()` applies it pre-tax with exact per-line rounding,
 * `frozen_totals` preserves it, the capture writes an idempotent
 * `marketing_discount_redemptions` row, analytics derives `discounts` by
 * subtraction. This port adds a RESOLVER and no arithmetic whatsoever.
 *
 * THE PORT RETURNS CANDIDATES AND THE SHOP PICKS, and that split is deliberate
 * rather than laziness. Spec D8 says the largest automatic discount wins. Largest
 * is a statement about a CART — a 15% code beats a ₦2,000 code on a big basket and
 * loses to it on a small one, and a free-delivery waiver depends on which zone was
 * chosen — and judging a cart is exactly what `discounts/port.ts` forbids this
 * subsystem from doing. So marketing answers "which offers is this person
 * entitled to, right now", and `priceCart()` prices each through the pure engine
 * and keeps the cheapest. The precedence rule stays the shop's, where the money is.
 *
 * `resolve()` READS AND RESERVES NOTHING, like `validate()` beside it. Two tabs
 * holding the last use of a capped campaign both see the discount; the cap is
 * settled at capture, where the money is.
 * ════════════════════════════════════════════════════════════════════════════
 */

/** What `marketing_promotions.purpose` is, mirrored so the shop can label a line
 *  ("Educator pricing applied") without importing marketing's schema. */
export type PromotionPurpose = 'campaign' | 'educator' | 'affiliate';

/**
 * A promotion the shopper is entitled to, reduced to what a cart needs.
 *
 * `discount` is the SAME `CodeDiscount` a typed code produces, and that is the
 * whole trick: the totals engine cannot tell the two apart and is not supposed to.
 */
export interface PromotionCandidate {
  /** `marketing_promotions.id` — written into `frozen_totals` for attribution. */
  promotionId: string;
  /** The stable handle, so a report can name the programme after a rename. */
  promotionKey: string;
  purpose: PromotionPurpose;
  /** `marketing_discount_codes.id`. */
  discountId: string;
  /** The literal, uppercase, as the redemption row will record it. */
  code: string;
  discount: CodeDiscount;
  /** Offered, and applied only when the shopper picks it. */
  optional?: boolean;
}

/**
 * A candidate AS THE SHOPPER SEES IT (migration 1540).
 *
 * DERIVED IN THE CART, NEVER BY MARKETING, and that is the reason it is a separate
 * type rather than extra fields on `PromotionCandidate`. What an offer is worth is a
 * statement about THIS basket — a 15 % code beats ₦2,000 on a big order and loses on a
 * small one — and marketing is not allowed to look at a cart. So `priceCart` prices
 * every candidate through the engine it already has and reports the delta, which means
 * the number a shopper switches to is the number the same code would really move.
 *
 * `savingMinor` is against the UNDISCOUNTED grand total, so it includes the VAT the
 * discount took out of the base. That is the figure the review step's total actually
 * drops by, which is the only promise this list is making.
 */
export interface PromotionOffer {
  /** `marketing_promotions.id` — what `PUT /checkout/promotion` takes back. */
  id: string;
  key: string;
  /** The literal, for the line that reads "PROMO-101 · auto applied". */
  code: string;
  /** The operator's own wording, render-final: "50% off Filament". */
  label: string;
  purpose: PromotionPurpose;
  savingMinor: number;
  /** Waits to be picked. Never applied on its own. */
  optional?: boolean;
}

/**
 * Why nothing was offered — a TYPED reason for the LOG, not for a shopper.
 *
 * A refusal here is not an error a checkout renders. An unentitled customer simply
 * pays the normal price, which is the pre-feature behaviour and therefore the safe
 * failure. The reason exists so an operator debugging "why didn't she get the
 * educator rate" gets a sentence rather than a silent zero, and so the eventual
 * storefront status line (§8.3) can explain eligibility without a second query.
 */
export type PromotionAbsence =
  /** Neither an email nor a customer id — guest checkout before the contact step.
   *  Spec D2: an identity-resolved benefit reaches signed-in shoppers only. */
  | 'no_identity'
  /** Identified, but holds no approved grant on an automatic promotion. */
  | 'no_grant'
  /** A grant exists and the promotion carries no `apply_mode = 'auto'` code, so
   *  there is nothing priced to offer. Normal for a reward-only programme. */
  | 'no_offer';

/**
 * The answer, as data — the same union shape `DiscountOutcome` uses, because it is
 * the same kind of question.
 *
 * `ok: true` means AT LEAST ONE candidate: an entitled shopper with nothing priced
 * to offer them is the `no_offer` arm, not an empty list, so a caller cannot forget
 * the difference between "nobody qualifies" and "somebody qualifies for nothing".
 */
export type PromotionResolution =
  | { ok: true; candidates: PromotionCandidate[] }
  | { ok: false; reason: PromotionAbsence };

/**
 * THE HARD LIMIT ON CANDIDATES.
 *
 * `priceCart()` prices one of these per round trip through a pure function, so the
 * ceiling bounds the arithmetic rather than the database. Eight is far above any
 * real deployment — a person is not plausibly an approved member of eight live
 * automatic programmes at once — and past it the honest answer is that the
 * selection is ordered by `key`, so which offers were considered stays
 * reproducible instead of depending on row order.
 */
export const MAX_PROMOTION_CANDIDATES = 8;

export interface PromotionPort {
  /**
   * Everything this customer is entitled to, right now, as discount rules.
   *
   * `email` OR `customerId` is enough and both may be given. The implementation
   * folds the address itself and looks the account's email up when only an id
   * arrived, because `shop_carts.email` is not filled until the payment step and
   * a signed-in shopper must get their benefit at the cart view too.
   *
   * `now` IS PASSED IN rather than read inside, for the reason `validate()` gives
   * — the schedule becomes reviewable, and one request cannot judge a promotion's
   * window a millisecond apart from its code's.
   *
   * NEVER THROWS ON BUSINESS STATE. A promotion that was archived between two
   * round trips answers `{ok: false, reason: 'no_grant'}` and the cart is priced
   * at full — a throw would refuse a checkout over a marketing configuration the
   * shopper has no opinion about.
   */
  resolve(input: {
    /** Where an affiliate's link is remembered. Absent outside a checkout. */
    cartId?: string;
    email: string | null;
    customerId: string | null;
    currency: string;
    now: number;
  }): Promise<PromotionResolution>;
}
