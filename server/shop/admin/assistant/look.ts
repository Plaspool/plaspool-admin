import type { AssistantBlock } from '../../../../shared/assistant';
import type { Domain } from '../../../../shared/roles';
import type { Call, Json } from '../../../mcp/internal';
import type { Era } from '../../era';
import { lagosDay, sayDay } from './period';
import { naira } from './tools';

const LISTED = 15;

type Cell = string | undefined;
interface List {
  title: string;
  domain: Domain;
  path: string;
  /** The words the screen can be narrowed by, when its own route has a search. */
  search?: string;
  /** Passed to the route as `status`. */
  status?: readonly string[];
  key: string;
  /** Follows the Pre-launch and Launch switch at the top of the admin. */
  byEra?: true;
  row: (r: Json) => Record<string, Cell>;
}

const day = (at: unknown): Cell => (typeof at === 'number' && at > 0 ? sayDay(lagosDay(at)) : undefined);
const say = (word: unknown): Cell => (typeof word === 'string' && word ? word.charAt(0).toUpperCase() + word.slice(1).replace(/_/g, ' ') : undefined);
const cut = (text: unknown, to = 90): Cell => (typeof text === 'string' && text ? (text.length > to ? `${text.slice(0, to - 1).trimEnd()}…` : text) : undefined);
const cash = (minor: unknown, currency: unknown = 'NGN'): Cell => {
  if (typeof minor !== 'number') return undefined;
  return currency === 'NGN' || !currency ? naira(minor) : `${(minor / 100).toLocaleString('en')} ${String(currency)}`;
};
const share = (bps: unknown): Cell => (typeof bps === 'number' ? `${bps / 100}%` : undefined);
const window = (r: Json): Record<string, Cell> => ({ Starts: day(r.startsAt), Ends: day(r.endsAt) });

/** Every list in the admin Loopy may read, through the same routes and permissions as the screens. */
export const LISTS = {
  orders: {
    title: 'Orders', domain: 'orders', byEra: true, path: '/shop/admin/orders', search: 'search', key: 'items',
    status: ['pending', 'paid', 'fulfilled', 'cancelled', 'refunded', 'partially_refunded'],
    row: ({ order: o, lines }) => ({ Order: o.orderNumber, Status: say(o.status), Placed: day(o.placedAt), Items: String((lines as Json[]).reduce((sum, l) => sum + l.qty, 0)), Total: cash(o.grandTotal, o.currency) }),
  },
  products: {
    title: 'Products', domain: 'products', byEra: true, path: '/shop/admin/products', key: 'items', status: ['draft', 'active', 'archived'],
    row: (p) => ({ Product: p.title, Status: say(p.status), Category: p.category, Updated: day(p.updatedAt) }),
  },
  categories: {
    title: 'Product categories', domain: 'products', path: '/shop/admin/categories', key: 'items',
    row: (c) => ({ Category: c.name, Products: String(c.count) }),
  },
  add_ons: {
    title: 'Add-ons', domain: 'products', path: '/shop/admin/add-ons', key: 'items',
    row: (a) => ({ 'Add-on': a.title, Price: cash(a.priceMinor, a.currency), Status: say(a.status) }),
  },
  price_and_stock_changes: {
    title: 'Price and stock changes', domain: 'analytics', path: '/shop/admin/audit', key: 'items',
    row: (a) => ({
      Product: a.productTitle ?? a.sku,
      Change: a.kind === 'stock' ? `Stock ${a.delta > 0 ? 'up' : 'down'} ${Math.abs(a.delta)}, to ${a.onHand}` : `Price ${a.previousAmount == null ? '' : `from ${cash(a.previousAmount, a.currency)} `}to ${cash(a.amount, a.currency)}`,
      When: day(a.occurredAt), By: a.actor ?? undefined, Why: cut(a.reason),
    }),
  },
  reviews: {
    title: 'Reviews', domain: 'products', path: '/shop/reviews', key: 'items', status: ['pending', 'approved', 'rejected', 'flagged'],
    row: (r) => ({ Product: r.productSlug, Stars: String(r.rating), Review: cut(r.body), Status: say(r.status), Date: day(r.createdAt) }),
  },
  print_requests: {
    title: '3D print requests', domain: 'orders', path: '/shop/admin/prints', key: 'items',
    row: (p) => ({ Request: p.reference, Print: `${p.spec?.quantity ?? 1} x ${p.spec?.name ?? ''}`, Stage: say(p.stage), Price: cash(p.quoteAmount), Asked: day(p.createdAt) }),
  },
  spool_returns: {
    title: 'Spool returns', domain: 'orders', path: '/marketing/returns', key: 'items',
    row: (r) => ({ Customer: r.customerName ?? r.customerEmail, Spools: String(r.qtyAccepted ?? r.qtyDeclared), Status: say(r.status), Asked: day(r.createdAt) }),
  },
  discount_codes: {
    title: 'Discount codes', domain: 'marketing', path: '/marketing/discounts', key: 'discounts',
    row: (d) => ({ Code: d.code, Gives: d.kind === 'percent' ? `${share(d.percentBps)} off` : d.kind === 'fixed_amount' ? `${cash(d.amountMinor, d.currency)} off` : d.combo ? `Combined: ${[d.combo.delivery ? 'free delivery' : '', ...d.combo.parts.map((p: Json) => `${p.kind === 'percent' ? share(p.percentBps) : cash(p.amountMinor, d.currency)} off${p.categories.length ? ` ${p.categories.join(', ')}` : ''}`)].filter(Boolean).join(', ')}` : 'Free delivery', Name: d.combo?.label, Status: say(d.status), Used: String(d.redeemedCount), Ends: day(d.endsAt) }),
  },
  promotions: {
    title: 'Promotions', domain: 'marketing', path: '/marketing/promotions', key: 'promotions',
    row: (p) => ({ Promotion: p.name, Status: say(p.status), Members: String(p.memberCount), 'Waiting on you': p.pendingCount ? String(p.pendingCount) : undefined, ...window(p) }),
  },
  banners: {
    title: 'Banners', domain: 'content', path: '/marketing/banners', key: 'banners',
    row: (b) => ({ Banner: b.title, Shows: b.placement === 'popup' ? 'Popup' : 'Top bar', Status: say(b.status), ...window(b) }),
  },
  affiliates: {
    title: 'Affiliates', domain: 'marketing', path: '/marketing/affiliates', key: 'affiliates',
    row: (a) => ({ Affiliate: a.name ?? a.email, Code: a.code ?? undefined, Status: a.active ? 'Active' : 'Removed', Orders: String(a.orders), 'Points earned': String(a.earned), 'Points now': String(a.balance), 'Points waiting': a.waiting ? String(a.waiting) : undefined }),
  },
  audiences: {
    title: 'Audiences', domain: 'marketing', path: '/marketing/audiences', key: 'audiences',
    row: (a) => ({ Audience: a.name, 'Who is in it': say(a.kind), 'Extra emails': String(a.memberCount) }),
  },
  blog_posts: {
    title: 'Blog posts', domain: 'content', path: '/posts', key: 'items',
    row: (p) => ({ Post: p.title || 'Untitled', Status: say(p.status), Category: p.category || undefined, Updated: day(p.updatedAt) }),
  },
  newsletters: {
    title: 'Newsletters', domain: 'marketing', path: '/admin/email/broadcasts', key: 'items',
    row: (b) => ({ Subject: b.subject, Status: say(b.status), Sent: String(b.sentCount), Failed: b.failedCount ? String(b.failedCount) : undefined, Created: day(b.createdAt) }),
  },
  delivery_prices: {
    title: 'Delivery prices', domain: 'settings', path: '/shop/admin/shipping-zones', key: 'items',
    row: (z) => ({ Zone: z.label, Options: (z.options as Json[]).map((o) => `${o.label} ${cash(o.amountMinor)}`).join(', ') || 'None', Tax: share(z.taxRateBps) }),
  },
  points_programmes: {
    title: 'Points programmes', domain: 'marketing', path: '/marketing/programs', key: 'programs',
    row: (p) => ({ Programme: p.name, Status: say(p.status), 'Points per item': p.pointsPerUnit == null ? undefined : String(p.pointsPerUnit), 'Cost of one item': cash(p.unitCostMinor) ?? 'Not set', 'Points given': String(p.awardedTotal) }),
  },
  team: {
    title: 'Team', domain: 'team', path: '/users', key: 'items',
    row: (u) => ({ Name: u.displayName || u.email, Role: say(u.role), Status: u.disabledAt ? 'Turned off' : 'Active', Joined: day(u.createdAt) }),
  },
} as const satisfies Record<string, List>;

export type ListName = keyof typeof LISTS;
export const LIST_NAMES = Object.keys(LISTS) as [ListName, ...ListName[]];
export const LIST_STATUSES = [...new Set(Object.values(LISTS as Record<string, List>).flatMap((l) => l.status ?? []))] as [string, ...string[]];

export async function readList(
  call: Call,
  a: { what: ListName; search?: string; status?: string; era: Era },
): Promise<{ data: unknown; block: AssistantBlock | null }> {
  const list: List = LISTS[a.what];
  const query = new URLSearchParams();
  if (a.status && list.status?.includes(a.status)) query.set('status', a.status);
  if (a.search && list.search) query.set(list.search, a.search);
  const body = await call('GET', query.size ? `${list.path}?${query}` : list.path);
  const wanted = a.search?.toLowerCase();
  const all = (body[list.key] as Json[])
    .map((r) => list.row(r))
    .filter((r) => !wanted || list.search || Object.values(r).some((v) => v?.toLowerCase().includes(wanted)))
    .filter((r) => !a.status || list.status?.includes(a.status) || r.Status?.toLowerCase() === a.status.replace(/_/g, ' ').toLowerCase());
  const rows = all.slice(0, LISTED);
  const labels = [...new Set(rows.flatMap((r) => Object.entries(r).flatMap(([k, v]) => (v === undefined ? [] : [k]))))];
  /* The route pages, so a count is only a total when there is no next page. */
  const more = Boolean(body.nextCursor) || all.length > rows.length;
  const view = list.byEra ? `This is the ${a.era === 'launch' ? 'Launch' : 'Pre-launch'} view, set by the switch at the top.` : undefined;
  const note = [more && `Showing the latest ${rows.length}. There are more on the ${list.title} screen.`, view].filter(Boolean).join(' ') || undefined;
  const narrowed = [a.status && say(a.status), a.search && `“${a.search}”`].filter(Boolean).join(' · ');
  const period = narrowed || 'As it stands now';
  return {
    data: { list: list.title, narrowedTo: narrowed || 'everything', ...(more ? { shown: rows.length, moreExist: true } : { total: rows.length }), rows, note },
    block: rows.length ? { kind: 'table', title: list.title, period, note, columns: labels.map((label) => ({ label })), rows: rows.map((r) => labels.map((l) => r[l] ?? '')) } : null,
  };
}

/** One order in full. The figures are the ones on its own page. */
export async function readOrder(call: Call, ref: string, seesCustomers: boolean): Promise<{ data: unknown; block: AssistantBlock }> {
  const { order: o, lines, fulfillments, payment, addOns } = await call('GET', /^ord_/.test(ref) ? `/shop/admin/orders/${encodeURIComponent(ref)}` : `/shop/admin/orders/by-number/${encodeURIComponent(ref)}`);
  const money = (n: number) => cash(n, o.currency)!;
  const rows = [
    { label: 'Status', value: say(o.status)! },
    { label: 'Placed', value: day(o.placedAt)! },
    ...(o.paidAt ? [{ label: 'Paid', value: day(o.paidAt)! }] : []),
    ...(lines as Json[]).map((l) => ({ label: `${l.qty} x ${l.title}`, value: money(l.lineTotal) })),
    ...((addOns ?? []) as Json[]).filter((x) => x.amount).map((x) => ({ label: x.title, value: money(x.amount) })),
    { label: 'Delivery', value: money(o.shippingTotal) },
    ...(o.taxTotal ? [{ label: 'VAT', value: money(o.taxTotal) }] : []),
    { label: 'Order total', value: money(o.grandTotal), total: true },
    ...(o.refundedTotal ? [{ label: 'Refunded', value: money(-o.refundedTotal) }] : []),
  ];
  const parcels = ((fulfillments ?? []) as Json[]).map((f) => say(f.status));
  return {
    data: {
      order: o.orderNumber, ...(seesCustomers ? { customer: o.shippingAddress?.name, email: o.email } : { customer: 'hidden, their role cannot open Customers' }),
      figures: rows, discountCode: o.discountCode ?? 'none', parcels: parcels.length ? parcels : 'none sent yet', payment: payment?.status ?? 'not recorded',
    },
    block: { kind: 'stats', title: `Order ${o.orderNumber}`, period: say(o.status)!, rows },
  };
}

/** One product in full, with the price, cost price and stock of every version. */
export async function readProduct(call: Call, id: string): Promise<{ data: unknown; block: AssistantBlock; missingCost: boolean }> {
  const { product: p } = await call('GET', `/shop/admin/products/${encodeURIComponent(id)}`);
  const versions = (p.variants as Json[]).map((v) => ({
    version: Object.values((v.optionValues ?? {}) as Record<string, string>).filter(Boolean).join(', ') || v.sku,
    price: cash(v.price?.amount, v.price?.currency) ?? 'Not set',
    costPrice: cash(v.costMinor) ?? 'Not set',
    profitOnEach: v.price && v.costMinor != null && v.price.currency === 'NGN' ? cash(v.price.amount - v.costMinor)! : 'Not known',
    available: String(v.available ?? 0),
    status: say(v.status)!,
  }));
  return {
    missingCost: versions.some((v) => v.costPrice === 'Not set'),
    data: { product: p.title, status: say(p.status), category: p.category, tags: p.tags, photos: p.imageIds.length + (p.coverImageId && !p.imageIds.includes(p.coverImageId) ? 1 : 0), overview: cut(p.overview ?? p.overviewFallback, 300), versions },
    block: {
      kind: 'table', title: p.title, period: say(p.status)!,
      columns: [{ label: 'Version' }, { label: 'Price', numeric: true }, { label: 'Cost', numeric: true }, { label: 'In stock', numeric: true }],
      rows: versions.map((v) => [v.version, v.price, v.costPrice, v.available]),
    },
  };
}
