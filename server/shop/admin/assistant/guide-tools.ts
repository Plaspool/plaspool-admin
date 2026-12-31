import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AssistantBlock, GuideBlock } from '../../../../shared/assistant';
import { ROLE_INFO, hasDomain, type Domain, type Role } from '../../../../shared/roles';
import type { Db } from '../../../db/client';
import { HOW_TO, HOW_TO_IDS, type HowToId } from '../../../mcp/how-to';
import { AffiliateChange, differences, examplesFor, guideFor, money, rulesInWords, withChange } from '../../../marketing/affiliates/change';
import { DOUBT_WORDS, type Doubt } from '../../../../shared/marketing/affiliate-earn';
import type { Json } from '../../../mcp/internal';
import { costSteps, plan, type Plan, type Task } from '../../../mcp/plans';
import { DEFAULT_ITEM_GRAMS } from '../../cart/checkout/courier-rates';
import { eraScope } from '../../era';
import { deliveryPrice, type Basket } from './delivery';
import { LISTS, LIST_NAMES, LIST_STATUSES, readList, readOrder, readProduct } from './look';
import { define, type AssistantTool, type ToolResult, type ToolScope } from './tools';

const COSTS_IN_ONE_GUIDE = 5;

export const DOMAIN_WORDS: Record<Domain, string> = {
  content: 'the blog and banners', products: 'products and stock', orders: 'orders', customers: 'customer names and details', payments: 'payments and refunds',
  marketing: 'promotions, discounts, points and newsletters', analytics: 'sales figures', settings: 'shop settings', team: 'the team', danger: 'owner-only settings',
};

/** Said the same way every time, so nobody is told a thing does not exist when it is only closed to them. */
export const noAccess = (role: Role, domain: Domain): string =>
  `Their role (${ROLE_INFO[role].label}) cannot open ${DOMAIN_WORDS[domain]}. Tell them exactly that, and that the owner can change their role under Settings, Team.`;

export class Closed extends Error {}
const need = (scope: ToolScope, domain: Domain) => {
  if (!hasDomain(scope.role, domain)) throw new Closed(noAccess(scope.role, domain));
};

const guideBlock = (p: Plan, note?: string): GuideBlock => ({ kind: 'guide', title: p.title, period: '', note, guide: { title: p.title, path: p.path, steps: p.steps } });
const howTo = (id: HowToId): GuideBlock => {
  const { domain: _domain, ...guide } = HOW_TO[id];
  return guideBlock(guide as Plan);
};

const like = (text: string) => `%${text.replace(/[\\%_]/g, '\\$&')}%`;
interface Version {
  id: string;
  productId: string;
  sku: string;
  name: string;
  product: string;
}
const readVersion = (r: Record<string, unknown>): Version => {
  const options = Object.values((r.option_values ?? {}) as Record<string, string>).filter(Boolean).join(', ');
  return { id: String(r.id), productId: String(r.product_id), sku: String(r.sku), product: String(r.title), name: options ? `${String(r.title)} (${options})` : String(r.title) };
};

/** Best sellers first: those are the ones that hold the profit figures back. */
async function withoutCost(db: Db): Promise<{ versions: Version[]; total: number }> {
  const res = await db.execute(sql`
    SELECT v.id, v.product_id, v.sku, v.option_values, p.title, count(*) OVER ()::int AS total,
           COALESCE((SELECT sum(l.qty) FROM shop_order_lines l JOIN shop_orders o ON o.id = l.order_id WHERE l.variant_id = v.id AND o.paid_at IS NOT NULL), 0) AS sold
      FROM shop_variants v JOIN shop_products p ON p.id = v.product_id
     WHERE v.cost_minor IS NULL AND v.status = 'active' AND p.deleted_at IS NULL
     ORDER BY sold DESC, p.title LIMIT ${COSTS_IN_ONE_GUIDE}`);
  return { versions: res.rows.map(readVersion), total: Number(res.rows[0]?.total ?? 0) };
}

/** The walk through the missing cost prices, or who to ask when this role may not add them. */
export async function costGuide(scope: ToolScope): Promise<{ block: GuideBlock | null; said: string }> {
  const { versions, total } = await withoutCost(scope.db);
  if (total === 0) return { block: null, said: 'Every product on sale has a cost price now. The ones missing belong to things no longer sold.' };
  if (!hasDomain(scope.role, 'products')) return { block: null, said: `${total} product versions have no cost price. ${noAccess(scope.role, 'products')}` };
  const more = total > versions.length ? `These are the ${versions.length} that sold most. ${total - versions.length} more to go after them.` : undefined;
  return {
    block: guideBlock({ title: total === 1 ? `Add the cost price of ${versions[0]!.name}` : 'Add the missing cost prices', path: `/products/${versions[0]!.productId}`, steps: versions.flatMap((v) => costSteps(v)) }, more),
    said: `${total} product versions have no cost price. A button that walks them through adding them is on the screen.`,
  };
}

const Words = z.string().trim().max(300).nullish().transform((v) => v || undefined);
const Amount = z.coerce.number().positive().max(100_000_000).nullish().transform((v) => v ?? undefined).catch(undefined);

export class Unclear extends Error {}

/** The model sends null for what it leaves out, and sometimes a number as "₦10,000". */
const loose = (v: unknown) => (v === null || v === '' ? undefined : typeof v === 'string' && /^₦?\s?[\d,]+(\.\d+)?%?$/.test(v) ? Number(v.replace(/[₦,%\s]/g, '')) : v);
const AFFILIATE_INPUT = Object.fromEntries(Object.entries(AffiliateChange.shape).map(([key, field]) => [key, z.preprocess(loose, field)]));

/** The product meant, from its name or the screen they are on. Asks instead of guessing when several fit. */
async function pickVersion(scope: ToolScope, item: string | undefined): Promise<Version> {
  const here = /^\/products\/(prd_[^/?]+)/.exec(scope.path)?.[1];
  if (!item && !here) throw new Unclear('Ask which product they mean.');
  const match = item
    ? sql`(p.title ILIKE ${like(item)} OR lower(v.sku) = lower(${item}) OR (p.title || ' ' || COALESCE((SELECT string_agg(value, ' ') FROM jsonb_each_text(v.option_values)), '')) ILIKE ${`%${item.replace(/[\\%_]/g, '\\$&').replace(/[\s(),]+/g, '%')}%`})`
    : sql`p.id = ${here}`;
  const res = await scope.db.execute(sql`
    SELECT v.id, v.product_id, v.sku, v.option_values, p.title FROM shop_variants v JOIN shop_products p ON p.id = v.product_id
     WHERE p.deleted_at IS NULL AND ${match} ORDER BY (lower(v.sku) = lower(${item ?? ''})) DESC, (lower(p.title) = lower(${item ?? ''})) DESC, v.status, p.title LIMIT 8`);
  const found = res.rows.map(readVersion);
  if (found.length === 0) throw new Unclear(`No product matches "${item ?? 'this page'}". Say so, and offer to list the products.`);
  if (found.length > 1 && found[0]!.sku.toLowerCase() !== item?.toLowerCase()) {
    throw new Unclear(`Several match. Ask which one they mean: ${found.map((v) => `${v.name}, code ${v.sku}`).join('; ')}.`);
  }
  return found[0]!;
}

async function pickProduct(scope: ToolScope, item: string | undefined): Promise<string> {
  const here = /^\/products\/(prd_[^/?]+)/.exec(scope.path)?.[1];
  if (!item && here) return here;
  if (!item) throw new Unclear('Ask which product they mean.');
  const res = await scope.db.execute(sql`
    SELECT DISTINCT p.id, p.title, (lower(p.title) = lower(${item})) AS exact FROM shop_products p LEFT JOIN shop_variants v ON v.product_id = p.id
     WHERE p.deleted_at IS NULL AND (p.title ILIKE ${like(item)} OR lower(v.sku) = lower(${item})) ORDER BY exact DESC, p.title LIMIT 8`);
  if (res.rows.length === 0) throw new Unclear(`No product matches "${item}". Say so, and offer to list the products.`);
  if (res.rows.length > 1 && res.rows[0]!.exact !== true) throw new Unclear(`Several match. Ask which one they mean: ${res.rows.map((r) => String(r.title)).join('; ')}.`);
  return String(res.rows[0]!.id);
}

async function orderNumber(scope: ToolScope, item: string | undefined): Promise<string> {
  if (item) return item.replace(/^(order|#)\s*#?/i, '').trim();
  const here = /^\/orders\/(ord_[^/?]+)/.exec(scope.path)?.[1];
  if (!here) throw new Unclear('Ask for the order number.');
  return String((await scope.call('GET', `/shop/admin/orders/${encodeURIComponent(here)}`)).order.orderNumber);
}

async function pickPromotion(scope: ToolScope, item: string | undefined): Promise<string> {
  const here = /^\/promotions\/(prm_[^/?]+)/.exec(scope.path)?.[1];
  if (!item && here) return here;
  const all = (await scope.call('GET', '/marketing/promotions')).promotions as Json[];
  const found = item ? all.filter((p) => p.name.toLowerCase().includes(item.toLowerCase())) : [];
  if (found.length === 1) return found[0].id;
  throw new Unclear(found.length ? `Several match. Ask which one: ${found.map((p) => p.name).join('; ')}.` : `Ask which promotion they mean: ${all.map((p) => p.name).slice(0, 8).join('; ') || 'there are none yet'}.`);
}

async function pickPrint(scope: ToolScope, item: string | undefined): Promise<string> {
  const here = /^\/prints\/([^/?]+)/.exec(scope.path)?.[1];
  if (!item && here) return decodeURIComponent(here);
  const all = (await scope.call('GET', '/shop/admin/prints')).items as Json[];
  const found = item ? all.filter((p) => p.reference.toLowerCase().includes(item.toLowerCase()) || p.spec?.name?.toLowerCase().includes(item.toLowerCase())) : [];
  if (found.length === 1) return found[0].id;
  throw new Unclear('Ask which 3D print request they mean, by its reference.');
}

interface Ask {
  item?: string;
  amount?: number;
  details?: string;
}
interface About {
  domain: Domain;
  says: string;
  task: (scope: ToolScope, a: Ask) => Promise<Task>;
}
const amountOf = (a: Ask, what: string) => {
  if (a.amount === undefined) throw new Unclear(`Ask for ${what}.`);
  return a.amount;
};
const detailsOf = (a: Ask, what: string) => {
  if (!a.details) throw new Unclear(`Ask ${what}.`);
  return a.details;
};

const gramsOf = (a: Ask) => {
  const said = /([\d,.]+)\s*(kg|kilo)?/i.exec(a.details ?? '');
  const grams = Math.round(Number(said?.[1]?.replace(/,/g, '')) * (said?.[2] ? 1000 : 1));
  if (!(grams > 0)) throw new Unclear('Ask for the packed weight in grams. It sets the delivery fee.');
  return grams;
};

/** Changes that concern one product, order or promotion, so the guide opens on it with the values filled in. */
const ABOUT = {
  set_cost_price: { domain: 'products', says: 'item, amount if known', task: async (s, a) => { const v = await pickVersion(s, a.item); return { task: 'set_cost_price', productId: v.productId, variantId: v.id, costNaira: a.amount }; } },
  change_price: { domain: 'products', says: 'item, amount', task: async (s, a) => { const v = await pickVersion(s, a.item); return { task: 'change_price', productId: v.productId, variantId: v.id, newPriceNaira: amountOf(a, 'the new price') }; } },
  change_stock: { domain: 'products', says: 'item, amount', task: async (s, a) => { const v = await pickVersion(s, a.item); return { task: 'change_stock', productId: v.productId, variantId: v.id, newStock: Math.round(amountOf(a, 'the new stock number')) }; } },
  edit_product: { domain: 'products', says: 'item, details', task: async (s, a) => ({ task: 'edit_product', productId: await pickProduct(s, a.item), what: detailsOf(a, 'what to change') }) },
  refund_order: { domain: 'payments', says: 'order number, amount', task: async (s, a) => ({ task: 'refund_order', orderNumber: await orderNumber(s, a.item), amountNaira: amountOf(a, 'how much to refund'), reason: a.details }) },
  cancel_order: { domain: 'payments', says: 'order number', task: async (s, a) => ({ task: 'cancel_order', orderNumber: await orderNumber(s, a.item) }) },
  send_order: { domain: 'orders', says: 'order number', task: async (s, a) => ({ task: 'send_order', orderNumber: await orderNumber(s, a.item) }) },
  create_discount: {
    domain: 'marketing', says: 'item = the code, amount, details = percent, naira or free delivery',
    task: async (_s, a) => {
      if (!a.item) throw new Unclear('Ask what the code should be.');
      if (/free/i.test(a.details ?? '')) return { task: 'create_discount', code: a.item, kind: 'free_shipping' };
      const amount = amountOf(a, 'how much it takes off');
      const fixed = /naira|₦|fixed|amount/i.test(a.details ?? '') || amount > 100;
      return { task: 'create_discount', code: a.item, ...(fixed ? { kind: 'fixed_amount' as const, amountNaira: amount } : { kind: 'percent' as const, percent: amount }) };
    },
  },
  create_promotion: { domain: 'marketing', says: 'details', task: async (_s, a) => ({ task: 'create_promotion', what: a.details ?? 'Give it a name, a discount, who gets it and dates.' }) },
  quote_print: {
    domain: 'orders',
    says: 'item, amount, details = packed weight in grams',
    task: async (s, a) => ({
      task: 'quote_print',
      printId: await pickPrint(s, a.item),
      priceNaira: amountOf(a, 'the price in naira'),
      packedWeightGrams: gramsOf(a),
    }),
  },
  turn_on_promotion: { domain: 'marketing', says: 'item', task: async (s, a) => ({ task: 'turn_on_promotion', promotionId: await pickPromotion(s, a.item) }) },
  pause_promotion: { domain: 'marketing', says: 'item', task: async (s, a) => ({ task: 'pause_promotion', promotionId: await pickPromotion(s, a.item) }) },
  change_promotion_dates: { domain: 'marketing', says: 'item, details', task: async (s, a) => ({ task: 'change_promotion_dates', promotionId: await pickPromotion(s, a.item), what: detailsOf(a, 'for the new dates') }) },
  change_promotion_discount: { domain: 'marketing', says: 'item, details', task: async (s, a) => ({ task: 'change_promotion_discount', promotionId: await pickPromotion(s, a.item), what: detailsOf(a, 'for the new discount') }) },
} as const satisfies Record<string, About>;
type AboutId = keyof typeof ABOUT;
const ABOUT_IDS = Object.keys(ABOUT) as AboutId[];
const TASK_IDS = ['missing_cost_prices', ...ABOUT_IDS, ...HOW_TO_IDS] as [string, ...string[]];

/** An order or product problem worth fixing, and the way to fix it. */
interface Check {
  domain: Domain;
  look: (scope: ToolScope) => Promise<{ title: string; detail: string; guide: GuideBlock | null } | null>;
}
const count = async (db: Db, query: ReturnType<typeof sql>) => Number((await db.execute(query)).rows[0]?.n ?? 0);
const several = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const go = (title: string, path: string, body: string): GuideBlock => guideBlock({ title, path, steps: [{ anchor: 'screen', title, body, advance: 'manual' }] });

const CHECKS: Check[] = [
  {
    domain: 'products',
    look: async (s) => {
      const { total } = await withoutCost(s.db);
      return total ? { title: 'Cost prices are missing', detail: `${several(total, 'product version has', 'product versions have')} none, so profit is incomplete.${total > COSTS_IN_ONE_GUIDE ? ` The guide covers the ${COSTS_IN_ONE_GUIDE} that sold most.` : ''}`, guide: (await costGuide(s)).block } : null;
    },
  },
  {
    domain: 'products',
    look: async ({ db, era }) => {
      const n = await count(db, sql`SELECT count(DISTINCT p.id)::int AS n FROM shop_products p JOIN shop_variants v ON v.product_id = p.id AND v.status = 'active' JOIN shop_inventory i ON i.variant_id = v.id WHERE p.status = 'active' AND p.deleted_at IS NULL AND i.on_hand - i.reserved <= 0 AND NOT i.backorderable AND ${eraScope('p.created_at', era)}`);
      return n ? { title: 'Out of stock', detail: `${several(n, 'product on sale has', 'products on sale have')} a version nobody can buy.`, guide: go('Update your stock', '/products/inventory', 'Rows at 0 cannot be bought. Press the number under Available to change it.') } : null;
    },
  },
  {
    domain: 'products',
    look: async ({ db, era }) => {
      const n = await count(db, sql`SELECT count(*)::int AS n FROM shop_products p WHERE p.status = 'active' AND p.deleted_at IS NULL AND p.cover_image_id IS NULL AND ${eraScope('p.created_at', era)}`);
      return n ? { title: 'No photo', detail: `${several(n, 'product on sale has', 'products on sale have')} no main photo.`, guide: go('Add product photos', '/products', 'Open the ones with no picture and add one under Media.') } : null;
    },
  },
  {
    domain: 'products',
    look: async ({ db }) => {
      const n = await count(db, sql`SELECT count(*)::int AS n FROM shop_reviews WHERE status = 'pending'`);
      return n ? { title: 'Reviews are waiting', detail: `${several(n, 'review is', 'reviews are')} hidden until you approve them.`, guide: howTo('check_reviews') } : null;
    },
  },
  {
    domain: 'orders',
    look: async ({ db }) => {
      const n = await count(db, sql`SELECT count(*)::int AS n FROM shop_print_requests WHERE status = 'submitted'`);
      return n ? { title: '3D prints need a price', detail: `${several(n, 'customer is', 'customers are')} waiting for one.`, guide: howTo('price_print_requests') } : null;
    },
  },
  {
    domain: 'marketing',
    look: async ({ call }) => {
      const { checks, payouts } = await call('GET', '/marketing/affiliates');
      const asked = (payouts as Json[]).filter((p) => p.status === 'requested').length;
      if (asked) return { title: 'Affiliates want to be paid', detail: `${several(asked, 'payout request is', 'payout requests are')} waiting.`, guide: howTo('affiliate_payouts') };
      return checks.length ? { title: 'Affiliate sales need checking', detail: `${several(checks.length, 'sale is', 'sales are')} held because it may be the same person again.`, guide: howTo('affiliate_sales') } : null;
    },
  },
  {
    domain: 'payments',
    look: async ({ call }) => {
      const p = await call('GET', '/shop/admin/payments/settings');
      if (p.gateways[p.activeProvider]?.hasKey) return null;
      const name = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
      const ready = Object.keys(p.gateways).filter((id) => p.gateways[id].hasKey && p.gateways[id].canCharge.includes('NGN'));
      const wrong = `${name(p.activeProvider)} has no keys, so cards will fail.`;
      return ready.length
        ? { title: 'Card payments are not ready', detail: `${wrong} You can switch to ${ready.map(name).join(' or ')}.`, guide: howTo('payment_settings') }
        : { title: 'Card payments are not ready', detail: `${wrong} Keys cannot be added in the admin. Ask your developer.`, guide: null };
    },
  },
  {
    domain: 'settings',
    look: async ({ call }) => {
      const zones = (await call('GET', '/shop/admin/shipping-zones')).items as Json[];
      const empty = zones.filter((z) => z.options.length === 0);
      if (zones.length && !empty.length) return null;
      return { title: 'Delivery prices are missing', detail: zones.length ? `${empty.map((z) => z.label).join(', ')} ${empty.length === 1 ? 'has' : 'have'} no delivery option.` : 'No delivery zones are set, so nobody can check out.', guide: howTo('delivery_prices') };
    },
  },
  {
    domain: 'settings',
    look: async ({ call }) => {
      const { settings: n } = await call('GET', '/shop/admin/notification-settings');
      if (n.notifyOnOrder && (n.notifyTeam || n.orderRecipients.length)) return null;
      return { title: 'Nobody is emailed about orders', detail: 'A new order can come in without anyone knowing.', guide: howTo('order_alerts') };
    },
  },
  {
    domain: 'danger',
    look: async ({ db }) => {
      const on = await count(db, sql`SELECT count(*)::int AS n FROM shop_survey_settings WHERE enabled`);
      return on ? null : { title: 'Buyers are not asked how they found you', detail: 'Turn it on to see where your customers come from.', guide: howTo('ask_how_they_heard') };
    },
  },
];

export const ADMIN_TOOLS: Record<string, AssistantTool> = {
  look_up: define({
    description: 'Read a list from anywhere in the admin as it is now. Not for sales figures.',
    domain: null,
    status: 'Looking through the admin',
    properties: {
      list: { type: 'string', enum: LIST_NAMES },
      search: { type: 'string', description: 'A word to narrow it. For orders: an exact order number or email' },
      status: { type: 'string', enum: LIST_STATUSES },
    },
    input: { list: z.enum(LIST_NAMES), search: Words, status: Words },
    run: async (scope, { list, search, status }) => {
      need(scope, LISTS[list].domain);
      return readList(scope.call, { what: list, search, status, era: scope.era });
    },
  }),

  open_one: define({
    description: 'Everything about one order (by number) or one product (by name): price, cost price, stock, items, status. Leave name out for the one on their screen.',
    domain: null,
    status: 'Opening it',
    properties: { kind: { type: 'string', enum: ['order', 'product'] }, name: { type: 'string' } },
    input: { kind: z.enum(['order', 'product']), name: Words },
    run: async (scope, { kind, name }): Promise<ToolResult> => {
      if (kind === 'order') {
        need(scope, 'orders');
        return readOrder(scope.call, await orderNumber(scope, name), scope.seesCustomers);
      }
      need(scope, 'products');
      const { missingCost, ...found } = await readProduct(scope.call, await pickProduct(scope, name));
      return { ...found, ...(missingCost ? { needs: 'cost prices' as const } : {}) };
    },
  }),

  show_how: define({
    description: `Puts a button on their screen that walks them through a change, step by step. Use it whenever they want something created, changed, sent, refunded or set up. Needs: ${ABOUT_IDS.map((id) => `${id} (${ABOUT[id].says})`).join(', ')}. The rest take only details.`,
    domain: null,
    status: 'Preparing the steps',
    properties: {
      task: { type: 'string', enum: TASK_IDS },
      item: { type: 'string', description: 'Product name, order number, promotion name or code. Leave out for the one on their screen' },
      amount: { type: 'number', description: 'Naira, percent or stock number, only if they said it' },
      details: { type: 'string', description: 'What they want, in their words' },
    },
    input: { task: z.enum(TASK_IDS), item: Words, amount: Amount, details: Words },
    run: async (scope, { task, ...a }) => {
      const ready = { result: 'A button that starts the steps is now on their screen. Nothing has changed yet: they make the change themselves.' };
      if (task === 'missing_cost_prices') {
        const { block, said } = await costGuide(scope);
        return { data: { result: said }, block };
      }
      const about = Object.hasOwn(ABOUT, task) ? (ABOUT[task as AboutId] as About) : null;
      need(scope, about ? about.domain : HOW_TO[task as HowToId].domain);
      const made = await plan(scope.call, about ? await about.task(scope, a) : { task: 'how_to', what: task as HowToId, note: a.details });
      return { data: { ...ready, guide: made.title, steps: made.steps.map((s) => s.title) }, block: guideBlock(made) };
    },
  }),

  affiliate_programme: define({
    description: 'How the affiliate programme is set up now, what real orders earn and save, held sales and payout requests. Use it for any question about affiliates, influencers, their points or the friend discount. look_up affiliates has the people.',
    domain: 'marketing',
    status: 'Reading the affiliate settings',
    properties: { orderNaira: { type: 'number', description: 'An order amount to work out, only if they gave one' } },
    input: { orderNaira: Amount },
    run: async ({ call }, { orderNaira }) => {
      const { settings, checks, payouts, applications } = await call('GET', '/marketing/affiliates');
      const rules = rulesInWords(settings);
      const waiting = (payouts as Json[]).filter((p) => p.status === 'requested');
      return {
        data: {
          rules,
          examples: examplesFor(settings, orderNaira ? Math.round(orderNaira * 100) : undefined),
          peopleWhoWantToJoin: applications,
          payoutsAskedFor: waiting.map((p) => ({ affiliate: p.name, amount: money(p.amountMinor) })),
          heldSales: (checks as Json[]).map((s) => ({ order: s.orderNumber, affiliate: s.affiliate, points: s.points, why: DOUBT_WORDS[s.reason as Doubt] })),
          alwaysTrue: 'A link counts once for each person and device. The friend discount comes off after the bulk discount and adds to nothing else. Affiliates cannot use their own link or another affiliate link.',
        },
        block: { kind: 'stats', title: 'Affiliate settings', period: 'As it stands now', rows: rules },
      };
    },
  }),

  change_affiliate_rules: define({
    description: 'Puts a button on their screen that walks them through changing the affiliate settings, with every value filled in. Pass everything they asked for in one call and leave out what they did not mention. "10 points for every ₦10,000, at most 250" is earnBy=spend, everyNaira=10000, pointsForEvery=10, mostPointsAnOrder=250.',
    domain: 'marketing',
    status: 'Preparing the steps',
    properties: z.toJSONSchema(AffiliateChange).properties as Record<string, unknown>,
    input: AFFILIATE_INPUT,
    run: async (scope, args) => {
      const change = args as AffiliateChange;
      const { settings } = await scope.call('GET', '/marketing/affiliates');
      const next = withChange(settings, change);
      const made = guideFor(settings, change);
      return {
        data: { result: 'A button that starts the steps is now on their screen. Nothing has changed yet: they press Save themselves.', willChange: differences(settings, next), afterThat: examplesFor(next) },
        block: guideBlock(made),
      };
    },
  }),

  delivery_price: define({
    description: 'What a customer pays for delivery to a place in Nigeria right now, and how it is worked out: which courier is switched on, the weight, the rounding, and the fixed price behind it. Use it for every question about delivery or shipping cost. look_up delivery_prices only has the fixed prices.',
    domain: null,
    status: 'Pricing the delivery',
    properties: {
      place: { type: 'string', description: 'State or area, such as Abuja, Lagos or Maitama' },
      product: { type: 'string', description: 'Only if they named one' },
      quantity: { type: 'integer', description: 'How many items, default 1' },
      kg: { type: 'number', description: 'Weight of each item, only if they said it' },
    },
    input: { place: z.string().trim().min(2).max(80), product: Words, quantity: Amount, kg: Amount },
    run: async (scope, { place, product, quantity, kg }) => {
      const basket: Basket = { title: 'item', qty: Math.min(500, Math.max(1, Math.round(quantity ?? 1))), grams: kg ? Math.round(kg * 1000) : DEFAULT_ITEM_GRAMS };
      if (product) {
        const version = await pickVersion(scope, product);
        const { rows } = await scope.db.execute(sql`SELECT COALESCE(shipping_weight_grams, weight_grams) AS grams FROM shop_variants WHERE id = ${version.id}`);
        basket.title = version.name;
        if (!kg) basket.grams = rows[0]?.grams == null ? null : Number(rows[0].grams);
      }
      return deliveryPrice(scope.db, place, basket);
    },
  }),

  check_setup: define({
    description: 'Looks for things not filled in or waiting on someone: missing cost prices, photos, stock, reviews, prints to price, payments, delivery prices, order emails. Use for "what should I fix" or when something looks wrong.',
    domain: null,
    status: 'Checking your setup',
    properties: {},
    input: {},
    run: async (scope) => {
      const mine = CHECKS.filter((c) => hasDomain(scope.role, c.domain));
      const found = (await Promise.all(mine.map((c) => c.look(scope)))).flatMap((f) => (f ? [f] : []));
      const closed = [...new Set(CHECKS.filter((c) => !hasDomain(scope.role, c.domain)).map((c) => DOMAIN_WORDS[c.domain]))];
      const note = closed.length ? `Not checked, because your role cannot open them: ${closed.join(', ')}.` : undefined;
      const block: AssistantBlock | null = found.length
        ? { kind: 'todo', title: 'Things to sort out', period: several(found.length, 'thing', 'things'), note, rows: found.map((f) => ({ title: f.title, detail: f.detail, guide: f.guide?.guide ?? null })) }
        : null;
      return { data: { thingsToFix: found.map((f) => ({ what: f.title, detail: f.detail, ...(f.guide ? {} : { button: 'none, say who can fix it' }) })), allClear: found.length === 0, note, result: found.length ? 'Each one below your answer has a Show me button, unless it says button: none.' : undefined }, block };
    },
  }),
};

/** What this role may be told about, so a closed door is named instead of a blank. */
export function accessWords(role: Role): string {
  const domains = Object.keys(DOMAIN_WORDS) as Domain[];
  const closed = domains.filter((d) => !hasDomain(role, d) && d !== 'danger');
  if (!closed.length) return `Their role is ${ROLE_INFO[role].label}, which can open everything.`;
  return `Their role is ${ROLE_INFO[role].label}. It cannot open: ${closed.map((d) => DOMAIN_WORDS[d]).join('; ')}. If they ask about one of those, say in one sentence that their role cannot open it and that the owner can change that under Settings, Team. Never say it does not exist, and never guess it.`;
}
