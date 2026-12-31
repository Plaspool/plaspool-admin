import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { MarketingConflictError, StaleMarketingWriteError } from '../errors';
import { newId } from '../ids';
import { pointsFor } from '../../../shared/marketing/affiliate-earn';
import { doubtAbout, readReferral, recordUse } from './referral';
import type { Doubt } from './referral';
import type { EarnRules, FriendRules } from '../../../shared/marketing/affiliate-earn';
import type { Db } from '../../db/client';
import type { ComboRule } from '../../../shared/commerce/combo';
import type { PromotionCandidate } from '../../../shared/marketing/promotions';

export const PROGRAMME_ID = 'prm_affiliate';
const DISCOUNT_ID = 'dsc_affiliate_template';
const DISCOUNT_CODE = 'AFFILIATE-TIERS';
const CURRENCY = 'NGN';

export interface Tier {
  fromMinor: number;
  percentBps: number;
}

export interface AffiliateSettings extends EarnRules, FriendRules {
  open: boolean;
  pointValueMinor: number;
  minPayoutPoints: number;
  /** Whether affiliates get money off their own orders. The levels are kept while it is off. */
  ownDiscount: boolean;
  minItems: number;
  tiers: Tier[];
  revision: number;
}

export class AffiliateRefusal extends MarketingConflictError {
  constructor(operation: 'not_enough_points' | 'payout_waiting' | 'already_decided' | 'try_again') {
    super(operation);
  }
}

const live = (now: number) => sql`
  p.status = 'active' AND (p.starts_at IS NULL OR p.starts_at <= ${now}) AND (p.ends_at IS NULL OR p.ends_at > ${now})`;

function toSettings(row: Record<string, unknown>): AffiliateSettings {
  const tiers = (typeof row.tiers === 'string' ? JSON.parse(row.tiers) : row.tiers) as Tier[];
  return {
    open: row.open === true,
    pointsPerOrder: Number(row.points_per_order),
    pointValueMinor: Number(row.point_value_minor),
    minOrderMinor: Number(row.min_order_minor),
    minPayoutPoints: Number(row.min_payout_points),
    ownDiscount: row.own_discount === true,
    minItems: Number(row.min_items),
    tiers: tiers
      .map((t) => ({ fromMinor: Number(t.fromMinor), percentBps: Number(t.percentBps) }))
      .sort((a, b) => a.fromMinor - b.fromMinor),
    earnBy: row.earn_by === 'spend' ? 'spend' : 'order',
    stepMinor: Number(row.step_minor),
    pointsPerStep: Number(row.points_per_step),
    maxPoints: row.max_points == null ? null : Number(row.max_points),
    friendPercentBps: Number(row.friend_percent_bps),
    friendMinOrderMinor: Number(row.friend_min_order_minor),
    friendMaxOffMinor: row.friend_max_off_minor == null ? null : Number(row.friend_max_off_minor),
    revision: Number(row.revision),
  };
}

export async function getAffiliateSettings(db: Db, now = Date.now()): Promise<AffiliateSettings> {
  const res = await db.execute(sql`
    SELECT s.*, EXISTS (SELECT 1 FROM marketing_promotions p WHERE p.id = ${PROGRAMME_ID} AND ${live(now)}) AS open
      FROM marketing_affiliate_settings s WHERE s.id = 'main'`);
  if (!res.rows[0]) throw new NotFoundError('affiliate settings');
  return toSettings(res.rows[0]);
}

/** What the shop may see: no levels while affiliates get nothing off their own orders. */
export const shownSettings = (s: AffiliateSettings): AffiliateSettings => (s.ownDiscount ? s : { ...s, tiers: [] });

export async function saveAffiliateSettings(
  db: Db,
  next: Omit<AffiliateSettings, 'revision'>,
  a: { expectedRevision: number; now: number },
): Promise<AffiliateSettings> {
  const froms = next.tiers.map((t) => t.fromMinor);
  if (new Set(froms).size !== froms.length) throw new BadRequestError('tiers');
  const res = await db.execute(sql`
    WITH saved AS (
      UPDATE marketing_affiliate_settings
         SET points_per_order = ${next.pointsPerOrder}, point_value_minor = ${next.pointValueMinor},
             min_order_minor = ${next.minOrderMinor}, min_payout_points = ${next.minPayoutPoints},
             own_discount = ${next.ownDiscount}, min_items = ${next.minItems}, tiers = ${JSON.stringify(next.tiers)}::jsonb,
             earn_by = ${next.earnBy}, step_minor = ${next.stepMinor}, points_per_step = ${next.pointsPerStep},
             max_points = ${next.maxPoints}::int, friend_percent_bps = ${next.friendPercentBps},
             friend_min_order_minor = ${next.friendMinOrderMinor}, friend_max_off_minor = ${next.friendMaxOffMinor}::bigint,
             revision = revision + 1, updated_at = ${a.now}
       WHERE id = 'main' AND revision = ${a.expectedRevision}
      RETURNING revision
    ), switched AS (
      UPDATE marketing_promotions
         SET status = CASE WHEN ${next.open}::boolean THEN 'active' ELSE 'paused' END,
             revision = revision + 1, updated_at = ${a.now}
       WHERE id = ${PROGRAMME_ID} AND EXISTS (SELECT 1 FROM saved)
         AND status <> CASE WHEN ${next.open}::boolean THEN 'active' ELSE 'paused' END
      RETURNING id
    )
    SELECT revision FROM saved`);
  const now = await getAffiliateSettings(db, a.now);
  if (!res.rows[0]) throw new StaleMarketingWriteError(a.expectedRevision, now.revision, 'settings', now);
  return now;
}

/** The affiliate's own discount. Only for a signed-in account, so typing somebody's email never unlocks it. */
export async function affiliateCandidates(
  db: Db,
  a: { customerId: string | null; currency: string; now: number },
): Promise<PromotionCandidate[]> {
  if (a.customerId === null || a.currency !== CURRENCY) return [];
  const res = await db.execute(sql`
    SELECT s.*, true AS open
      FROM marketing_affiliate_settings s
      JOIN marketing_promotions p ON p.id = ${PROGRAMME_ID} AND ${live(a.now)}
      JOIN marketing_promotion_grants g ON g.promotion_id = p.id AND g.status = 'approved'
      JOIN shop_customers c ON c.id = ${a.customerId} AND lower(btrim(c.email)) = g.customer_email
     WHERE s.id = 'main' AND s.own_discount`);
  if (!res.rows[0]) return [];
  const settings = toSettings(res.rows[0]);
  return settings.tiers.map((tier, i) => {
    const above = settings.tiers[i + 1];
    return candidate({
      label: `${tier.percentBps / 100}% affiliate discount`,
      percentBps: tier.percentBps,
      maxOffMinor: null,
      minSpendMinor: tier.fromMinor,
      maxSpendMinor: above ? above.fromMinor - 1 : null,
      minItems: settings.minItems,
      signedInOnly: true,
    });
  });
}

/** The buyer's discount for coming through an affiliate's link, once for each person and device. */
export async function friendCandidates(db: Db, a: { cartId: string; currency: string; now: number }): Promise<PromotionCandidate[]> {
  if (a.currency !== CURRENCY) return [];
  const tagged = await db.execute(sql`SELECT 1 FROM shop_carts WHERE id = ${a.cartId} AND referral_code IS NOT NULL`);
  if (tagged.rows.length === 0) return [];
  const settings = await getAffiliateSettings(db, a.now);
  if (!settings.open || settings.friendPercentBps === 0 || !(await readReferral(db, { cartId: a.cartId }))) return [];
  return [
    candidate({
      label: `${settings.friendPercentBps / 100}% off from a friend’s link`,
      percentBps: settings.friendPercentBps,
      maxOffMinor: settings.friendMaxOffMinor,
      minSpendMinor: settings.friendMinOrderMinor || null,
      maxSpendMinor: null,
      minItems: null,
      signedInOnly: false,
    }),
  ];
}

/** Always worked out on top of the bulk price, and never beside another discount. */
function candidate(a: {
  label: string;
  percentBps: number;
  maxOffMinor: number | null;
  minSpendMinor: number | null;
  maxSpendMinor: number | null;
  minItems: number | null;
  signedInOnly: boolean;
}): PromotionCandidate {
  const combo: ComboRule = {
    label: a.label,
    delivery: null,
    parts: [{ kind: 'percent', percentBps: a.percentBps, amountMinor: null, capMinor: null, categories: [], tags: [] }],
    overlap: 'best',
    maxOffMinor: a.maxOffMinor,
    maxCountsVat: false,
    minPayMinor: null,
    skipBulk: false,
    allowPoints: true,
    conditions: {
      minSpendMinor: a.minSpendMinor,
      maxSpendMinor: a.maxSpendMinor,
      minItems: a.minItems,
      maxItems: null,
      ...(a.minItems === null ? {} : { countIn: ['Filament'] }),
      regions: [],
      days: [],
      fromHour: null,
      toHour: null,
      signedInOnly: a.signedInOnly,
      firstOrderOnly: false,
      audienceId: null,
      perCustomerLimit: null,
      budgetMinor: null,
    },
  };
  return {
    promotionId: PROGRAMME_ID,
    promotionKey: 'affiliate',
    purpose: 'affiliate',
    discountId: DISCOUNT_ID,
    code: DISCOUNT_CODE,
    discount: { code: DISCOUNT_CODE, label: a.label, kind: 'combo', currency: CURRENCY, combo },
  };
}

/** Pays the affiliate whose link brought a paid order. Safe to run twice: one entry per order. */
export async function creditSale(db: Db, orderId: string, now: number): Promise<void> {
  const res = await db.execute(sql`
    SELECT o.checkout_id, o.email, o.customer_id, o.currency, o.discount_code,
           o.subtotal - COALESCE(o.discount_amount_minor, 0) AS spent
      FROM shop_orders o JOIN shop_carts c ON c.id = o.checkout_id
     WHERE o.id = ${orderId} AND c.referral_code IS NOT NULL`);
  const order = res.rows[0];
  if (!order) return;
  const settings = await getAffiliateSettings(db, now);
  if (!settings.open) return;
  const referral = await readReferral(db, {
    cartId: String(order.checkout_id),
    orderId,
    email: order.email == null ? null : String(order.email),
    customerId: order.customer_id == null ? null : String(order.customer_id),
  });
  if (!referral) return;

  const points =
    order.currency === CURRENCY ? pointsFor(settings, Number(order.spent)) : settings.earnBy === 'order' ? settings.pointsPerOrder : 0;
  if (points === 0 && order.discount_code !== DISCOUNT_CODE) return;
  const doubt = points > 0 ? await doubtAbout(db, referral, orderId, now) : null;
  await recordUse(db, referral, orderId, now);
  if (points === 0) return;
  await db.execute(sql`
    INSERT INTO marketing_affiliate_entries (id, email, kind, points, order_id, created_at, review, review_reason)
    VALUES (${newId('afe_')}, ${referral.affiliate}, 'sale', ${points}, ${orderId}, ${now},
            ${doubt === null ? null : 'waiting'}::text, ${doubt}::text)
    ON CONFLICT (order_id) DO NOTHING`);
}

/** Sales that look like the same person again, for staff to decide. */
export async function salesToCheck(db: Db) {
  const res = await db.execute(sql`
    SELECT e.id, e.email, e.points, e.review_reason, e.created_at, a.name, o.id AS order_id, o.order_number, o.email AS buyer,
           o.grand_total
      FROM marketing_affiliate_entries e
      JOIN marketing_affiliates a ON a.email = e.email
      JOIN shop_orders o ON o.id = e.order_id
     WHERE e.review = 'waiting' AND o.status NOT IN ('cancelled', 'refunded')
     ORDER BY e.created_at LIMIT 50`);
  return res.rows.map((row) => ({
    id: String(row.id),
    affiliate: String(row.name ?? row.email),
    points: Number(row.points),
    reason: String(row.review_reason) as Doubt,
    orderId: String(row.order_id),
    orderNumber: String(row.order_number),
    buyer: row.buyer == null ? null : String(row.buyer),
    totalMinor: Number(row.grand_total),
    createdAt: Number(row.created_at),
  }));
}

export async function decideSale(
  db: Db,
  a: { id: string; decision: 'counted' | 'refused'; actorId: string; now: number },
): Promise<void> {
  const res = await db.execute(sql`
    UPDATE marketing_affiliate_entries
       SET review = ${a.decision}, reviewed_at = ${a.now}, reviewed_by = ${a.actorId}::uuid
     WHERE id = ${a.id} AND review = 'waiting' RETURNING id`);
  if (res.rows[0]) return;
  const there = await db.execute(sql`SELECT 1 FROM marketing_affiliate_entries WHERE id = ${a.id} AND review IS NOT NULL`);
  if (there.rows.length === 0) throw new NotFoundError(a.id);
  throw new AffiliateRefusal('already_decided');
}

/*
 * A sale counts once its order is sent, and stops counting if the order is refunded or cancelled.
 * A one-use code can be paid with on two open checkouts, so a voucher costs its points per use.
 */
const LEDGER = sql`
  SELECT e.id, e.email, e.kind, e.note, e.created_at, e.review, o.order_number, d.code AS voucher_code,
         COALESCE(d.redeemed_count, 0) AS voucher_used,
         CASE WHEN e.kind = 'voucher' THEN e.points * GREATEST(1, COALESCE(d.redeemed_count, 1)) ELSE e.points END AS points,
         CASE WHEN e.review = 'refused' THEN 'cancelled'
              WHEN e.review = 'waiting' AND o.status NOT IN ('cancelled', 'refunded') THEN 'waiting'
              WHEN e.kind <> 'sale' OR o.status IN ('fulfilled', 'partially_refunded') THEN 'ready'
              WHEN o.status IN ('pending', 'paid') THEN 'waiting'
              ELSE 'cancelled' END AS state
    FROM marketing_affiliate_entries e
    LEFT JOIN shop_orders o ON o.id = e.order_id
    LEFT JOIN marketing_discount_codes d ON d.id = e.discount_id`;

const SUMS = sql`
  COALESCE(sum(l.points) FILTER (WHERE l.state = 'ready'), 0)::int AS balance,
  COALESCE(sum(l.points) FILTER (WHERE l.state = 'waiting'), 0)::int AS waiting,
  COALESCE(sum(l.points) FILTER (WHERE l.kind = 'sale' AND l.state = 'ready'), 0)::int AS earned,
  (count(*) FILTER (WHERE l.kind = 'sale' AND l.state <> 'cancelled'))::int AS orders`;

const sums = (row: Record<string, unknown>) => ({
  balance: Number(row.balance),
  waiting: Number(row.waiting),
  earned: Number(row.earned),
  orders: Number(row.orders),
});

const codeFrom = (name: string | null) => {
  const word = (name ?? '').trim().split(/\s+/)[0]!.normalize('NFKD').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 10);
  return `${word || 'SPOOL'}${(1000 + (randomBytes(2).readUInt16BE() % 9000)).toString()}`;
};

/** The questions this person was asked, and what they answered. */
export async function affiliateApplication(
  db: Db,
  email: string,
): Promise<{ questions: { key: string; label: string; kind: string }[]; answers: Record<string, string> }> {
  const res = await db.execute(sql`
    SELECT p.evidence_fields AS questions, g.evidence AS answers
      FROM marketing_promotion_grants g JOIN marketing_promotions p ON p.id = g.promotion_id
     WHERE g.promotion_id = ${PROGRAMME_ID} AND g.customer_email = ${email}`);
  const row = res.rows[0] as { questions: { key: string; label: string; kind: string }[]; answers: Record<string, string> } | undefined;
  return row ?? { questions: [], answers: {} };
}

export async function isAffiliate(db: Db, email: string): Promise<boolean> {
  const res = await db.execute(sql`
    SELECT 1 FROM marketing_promotion_grants
     WHERE promotion_id = ${PROGRAMME_ID} AND customer_email = ${email} AND status = 'approved'`);
  return res.rows.length > 0;
}

async function readAffiliate(db: Db, email: string) {
  const res = await db.execute(sql`
    SELECT a.email, a.code, a.name, a.revision, ${SUMS}
      FROM marketing_affiliates a LEFT JOIN (${LEDGER}) l ON l.email = a.email
     WHERE a.email = ${email} GROUP BY a.email`);
  const row = res.rows[0];
  if (!row) return null;
  return { email, code: String(row.code), name: row.name == null ? null : String(row.name), revision: Number(row.revision), ...sums(row) };
}

/** Members get their link the first time anyone looks at them. */
export async function ensureAffiliate(db: Db, email: string, now: number) {
  const found = await readAffiliate(db, email);
  if (found) return found;
  const who = await db.execute(sql`SELECT display_name AS name FROM shop_customers WHERE lower(btrim(email)) = ${email} LIMIT 1`);
  const name = who.rows[0]?.name == null ? null : String(who.rows[0].name);
  for (let i = 0; i < 6; i += 1) {
    await db.execute(sql`
      INSERT INTO marketing_affiliates (email, code, name, created_at)
      VALUES (${email}, ${codeFrom(name)}, ${name}, ${now}) ON CONFLICT DO NOTHING`);
    const made = await readAffiliate(db, email);
    if (made) return made;
  }
  throw new AffiliateRefusal('try_again');
}

function toPayout(row: Record<string, unknown>) {
  return {
    id: String(row.id),
    email: String(row.email),
    name: row.name == null ? null : String(row.name),
    points: Number(row.points),
    amountMinor: Number(row.amount_minor),
    bankName: String(row.bank_name),
    accountNumber: String(row.account_number),
    accountName: String(row.account_name),
    status: String(row.status) as 'requested' | 'paid' | 'declined',
    note: row.note == null ? null : String(row.note),
    createdAt: Number(row.created_at),
    decidedAt: row.decided_at == null ? null : Number(row.decided_at),
  };
}
export type Payout = ReturnType<typeof toPayout>;

export async function affiliateHistory(db: Db, email: string) {
  const [entries, payouts] = await Promise.all([
    db.execute(sql`SELECT l.* FROM (${LEDGER}) l WHERE l.email = ${email} ORDER BY l.created_at DESC, l.id DESC LIMIT 100`),
    db.execute(sql`
      SELECT p.*, a.name FROM marketing_affiliate_payouts p JOIN marketing_affiliates a ON a.email = p.email
       WHERE p.email = ${email} ORDER BY p.created_at DESC LIMIT 20`),
  ]);
  return {
    entries: entries.rows.map((row) => ({
      id: String(row.id),
      kind: String(row.kind) as 'sale' | 'voucher' | 'payout' | 'payout_return' | 'manual',
      points: Number(row.points),
      state: String(row.state) as 'ready' | 'waiting' | 'cancelled',
      review: row.review == null ? null : (String(row.review) as 'waiting' | 'counted' | 'refused'),
      note: row.note == null ? null : String(row.note),
      orderNumber: row.order_number == null ? null : String(row.order_number),
      voucherCode: row.voucher_code == null ? null : String(row.voucher_code),
      voucherUsed: Number(row.voucher_used) > 0,
      createdAt: Number(row.created_at),
    })),
    payouts: payouts.rows.map(toPayout),
  };
}

/** Every spend bumps the affiliate's revision, so two at once cannot both use the same points. */
async function spendable(db: Db, email: string, points: number) {
  const me = await readAffiliate(db, email);
  if (!me) throw new NotFoundError(email);
  if (me.balance < points) throw new AffiliateRefusal('not_enough_points');
  return { me, claim: sql`
    claim AS (
      UPDATE marketing_affiliates SET revision = revision + 1
       WHERE email = ${email} AND revision = ${me.revision} RETURNING email
    )` };
}

export async function makeVoucher(db: Db, a: { email: string; points: number; now: number }) {
  const settings = await getAffiliateSettings(db, a.now);
  const { claim } = await spendable(db, a.email, a.points);
  const code = `AFF-${randomBytes(5).toString('hex').toUpperCase()}`;
  const amountMinor = a.points * settings.pointValueMinor;
  if (amountMinor > 2_147_483_647) throw new BadRequestError('points');
  const discountId = newId('dsc_');
  const res = await db.execute(sql`
    WITH ${claim}, code AS (
      INSERT INTO marketing_discount_codes
             (id, code, kind, amount_minor, currency, max_redemptions, note, created_at, updated_at)
      SELECT ${discountId}, ${code}, 'fixed_amount', ${amountMinor}::int, ${CURRENCY}, 1,
             ${`Made from affiliate points by ${a.email}`}, ${a.now}, ${a.now} FROM claim
      RETURNING id
    )
    INSERT INTO marketing_affiliate_entries (id, email, kind, points, discount_id, created_at)
    SELECT ${newId('afe_')}, claim.email, 'voucher', ${-a.points}::int, code.id, ${a.now} FROM claim, code
    RETURNING id`);
  if (!res.rows[0]) throw new AffiliateRefusal('try_again');
  return { code, amountMinor };
}

export async function requestPayout(
  db: Db,
  a: { email: string; points: number; bankName: string; accountNumber: string; accountName: string; now: number },
): Promise<Payout> {
  const settings = await getAffiliateSettings(db, a.now);
  if (a.points < settings.minPayoutPoints) throw new BadRequestError('points');
  const open = await db.execute(sql`
    SELECT 1 FROM marketing_affiliate_payouts WHERE email = ${a.email} AND status = 'requested'`);
  if (open.rows.length > 0) throw new AffiliateRefusal('payout_waiting');
  const { me, claim } = await spendable(db, a.email, a.points);
  const id = newId('apo_');
  const res = await db.execute(sql`
    WITH ${claim}, asked AS (
      INSERT INTO marketing_affiliate_payouts
             (id, email, points, amount_minor, bank_name, account_number, account_name, created_at)
      SELECT ${id}, claim.email, ${a.points}::int, ${a.points * settings.pointValueMinor}::bigint,
             ${a.bankName}, ${a.accountNumber}, ${a.accountName}, ${a.now} FROM claim
      RETURNING *
    ), entry AS (
      INSERT INTO marketing_affiliate_entries (id, email, kind, points, payout_id, created_at)
      SELECT ${newId('afe_')}, asked.email, 'payout', -asked.points, asked.id, ${a.now} FROM asked
      RETURNING id
    )
    SELECT asked.*, ${me.name}::text AS name FROM asked, entry`);
  if (!res.rows[0]) throw new AffiliateRefusal('try_again');
  return toPayout(res.rows[0]);
}

export async function decidePayout(
  db: Db,
  a: { id: string; decision: 'paid' | 'declined'; note: string | null; actorId: string; now: number },
): Promise<Payout> {
  const res = await db.execute(sql`
    WITH done AS (
      UPDATE marketing_affiliate_payouts
         SET status = ${a.decision}, note = ${a.note}, decided_at = ${a.now}, decided_by = ${a.actorId}::uuid
       WHERE id = ${a.id} AND status = 'requested'
      RETURNING *
    ), back AS (
      INSERT INTO marketing_affiliate_entries (id, email, kind, points, payout_id, created_at)
      SELECT ${newId('afe_')}, done.email, 'payout_return', done.points, done.id, ${a.now}
        FROM done WHERE done.status = 'declined'
      RETURNING id
    )
    SELECT done.*, a.name FROM done JOIN marketing_affiliates a ON a.email = done.email`);
  if (res.rows[0]) return toPayout(res.rows[0]);
  const there = await db.execute(sql`SELECT 1 FROM marketing_affiliate_payouts WHERE id = ${a.id}`);
  if (there.rows.length === 0) throw new NotFoundError(a.id);
  throw new AffiliateRefusal('already_decided');
}

export async function adjustPoints(db: Db, a: { email: string; points: number; note: string; now: number }) {
  if (!(await isAffiliate(db, a.email))) throw new NotFoundError(a.email);
  await ensureAffiliate(db, a.email, a.now);
  await db.execute(sql`
    INSERT INTO marketing_affiliate_entries (id, email, kind, points, note, created_at)
    VALUES (${newId('afe_')}, ${a.email}, 'manual', ${a.points}, ${a.note}, ${a.now})`);
  return readAffiliate(db, a.email);
}

export async function listAffiliates(db: Db) {
  const [people, payouts, pending, checks] = await Promise.all([
    db.execute(sql`
      SELECT g.customer_email AS email, g.status, g.created_at, a.code, COALESCE(a.name, c.name) AS name, ${SUMS}
        FROM marketing_promotion_grants g
        LEFT JOIN marketing_affiliates a ON a.email = g.customer_email
        LEFT JOIN LATERAL (SELECT display_name AS name FROM shop_customers WHERE lower(btrim(email)) = g.customer_email LIMIT 1) c ON true
        LEFT JOIN (${LEDGER}) l ON l.email = g.customer_email
       WHERE g.promotion_id = ${PROGRAMME_ID} AND g.status IN ('approved', 'suspended')
       GROUP BY g.customer_email, g.status, g.created_at, a.code, a.name, c.name
       ORDER BY earned DESC, g.created_at DESC LIMIT 500`),
    db.execute(sql`
      SELECT p.*, a.name FROM marketing_affiliate_payouts p JOIN marketing_affiliates a ON a.email = p.email
       ORDER BY (p.status = 'requested') DESC, p.created_at DESC LIMIT 50`),
    db.execute(sql`
      SELECT count(*)::int AS n FROM marketing_promotion_grants
       WHERE promotion_id = ${PROGRAMME_ID} AND status = 'pending'`),
    salesToCheck(db),
  ]);
  return {
    affiliates: people.rows.map((row) => ({
      email: String(row.email),
      name: row.name == null ? null : String(row.name),
      code: row.code == null ? null : String(row.code),
      active: row.status === 'approved',
      joinedAt: Number(row.created_at),
      ...sums(row),
    })),
    payouts: payouts.rows.map(toPayout),
    checks,
    applications: Number(pending.rows[0]?.n ?? 0),
  };
}
