import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AuthUser } from '../../shared/types';
import { isAdminRole } from '../../shared/roles';
import { GUIDE_ANCHORS, GUIDE_ANCHOR_IDS } from '../../shared/guides';
import type { GuideStep } from '../../shared/guides';
import { deriveBannerStatus } from '../../shared/marketing/banners';
import { POPUP_PAGES, POPUP_TEMPLATES, popupLimitWords, popupSettings } from '../../shared/marketing/popups';
import { AUDIENCE_KINDS } from '../marketing/schema';
import type { Db } from '../db/client';
import { saveGuide } from './guides';
import { moneyText } from './internal';
import type { Call, Json } from './internal';
import { READ, WRITE, tool } from './tool';

/* The only paths this server reads. `:id` marks the ones that need an id. */
const RESOURCES = {
  stats: '/shop/admin/stats',
  analytics: '/shop/admin/analytics',
  discount_analytics: '/shop/admin/analytics/discounts',
  heard_from: '/shop/admin/analytics/heard-from',
  orders: '/shop/admin/orders',
  order: '/shop/admin/orders/:id',
  order_by_number: '/shop/admin/orders/by-number/:id',
  products: '/shop/admin/products',
  product: '/shop/admin/products/:id',
  categories: '/shop/admin/categories',
  tags: '/shop/admin/tags',
  inventory: '/shop/admin/inventory',
  customers: '/shop/admin/customers',
  not_bought: '/shop/admin/customers/prospects',
  reviews: '/shop/reviews',
  returns: '/marketing/returns',
  discounts: '/marketing/discounts',
  promotions: '/marketing/promotions',
  promotion: '/marketing/promotions/:id',
  promotion_launch: '/marketing/promotions/:id/launch',
  banners: '/marketing/banners',
  audiences: '/marketing/audiences',
  audience: '/marketing/audiences/:id',
  audience_sizes: '/marketing/audiences/reach',
  posts: '/posts',
  marketing: '/marketing/summary',
  delivery_zones: '/shop/admin/shipping-zones',
  prints: '/shop/admin/prints',
  print: '/shop/admin/prints/:id',
  audit: '/shop/admin/audit',
} as const;
type Resource = keyof typeof RESOURCES;

const Naira = z.number().positive().max(100_000_000);
const Id = z.string().min(1).max(128);
const When = z.iso.datetime({ offset: true }).nullable().optional();
const epoch = (value: string | null | undefined) => (value ? Date.parse(value) : value);

const Task = z.discriminatedUnion('task', [
  z.object({ task: z.literal('refund_order'), orderNumber: Id, amountNaira: Naira, reason: z.string().max(300).optional() }),
  z.object({ task: z.literal('cancel_order'), orderNumber: Id }),
  z.object({ task: z.literal('change_price'), productId: Id, variantId: Id, newPriceNaira: Naira }),
  z.object({
    task: z.literal('create_discount'),
    code: z.string().trim().min(1).max(64),
    kind: z.enum(['percent', 'fixed_amount', 'free_shipping']),
    percent: z.number().positive().max(100).optional(),
    amountNaira: Naira.optional(),
  }),
  z.object({ task: z.literal('quote_print'), printId: Id, priceNaira: Naira, packedWeightGrams: z.number().int().positive().max(100_000) }),
  z.object({ task: z.literal('create_promotion'), what: z.string().min(1).max(600).describe('Name, discount, who gets it and dates') }),
  z.object({ task: z.literal('turn_on_promotion'), promotionId: Id }),
  z.object({ task: z.literal('pause_promotion'), promotionId: Id }),
  z.object({ task: z.literal('change_promotion_dates'), promotionId: Id, what: z.string().min(1).max(300).describe('The new start or end, with times') }),
  z.object({ task: z.literal('change_promotion_discount'), promotionId: Id, what: z.string().min(1).max(300) }),
  z.object({ task: z.literal('change_delivery_prices'), what: z.string().min(1).max(400).describe('What to change, with amounts') }),
  z.object({ task: z.literal('change_payment_settings'), what: z.string().min(1).max(400) }),
  z.object({ task: z.literal('record_manual_sale'), what: z.string().min(1).max(600).describe('Customer, items, quantities and amounts') }),
  z.object({
    task: z.literal('custom'),
    title: z.string().min(1).max(120),
    path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).max(200).describe('Admin screen, e.g. /products/<id>'),
    steps: z
      .array(
        z.object({
          anchor: z.enum(GUIDE_ANCHOR_IDS),
          title: z.string().min(1).max(80),
          body: z.string().max(300),
          value: z.string().max(200).optional(),
          advance: z.enum(['click', 'input', 'manual']),
        }),
      )
      .min(1)
      .max(12),
  }),
]);
type Task = z.infer<typeof Task>;

const plain = (naira: number) => (Number.isInteger(naira) ? String(naira) : naira.toFixed(2));
const text = (naira: number) => moneyText(Math.round(naira * 100));

const step = (
  anchor: GuideStep['anchor'],
  advance: GuideStep['advance'],
  title: string,
  body: string,
  value?: string,
): GuideStep => ({ anchor, advance, title, body, ...(value ? { value } : {}) });

async function plan(call: Call, t: Task): Promise<{ title: string; path: string; steps: GuideStep[] }> {
  switch (t.task) {
    case 'refund_order': {
      const { order } = await call('GET', `/shop/admin/orders/by-number/${encodeURIComponent(t.orderNumber)}`);
      if (Math.round(t.amountNaira * 100) > order.grandTotal) {
        throw new Error(`That is more than the order total of ${moneyText(order.grandTotal, order.currency)}.`);
      }
      return {
        title: `Refund ${text(t.amountNaira)} on ${order.orderNumber}`,
        path: `/orders/${order.id}`,
        steps: [
          step('order-actions', 'click', 'Open More actions', `This is order ${order.orderNumber}, ${order.email}.`),
          step('order-refund', 'click', 'Choose Refund payment', 'This only opens the refund window.'),
          step('refund-amount', 'input', 'Enter the amount', 'Check it matches what you agreed.', plain(t.amountNaira)),
          ...(t.reason ? [step('refund-reason', 'input', 'Add the reason', 'Only your team sees this.', t.reason)] : []),
          step('refund-confirm', 'click', `Refund ${text(t.amountNaira)}`, 'Pressing this sends the money back. It cannot be undone.'),
        ],
      };
    }
    case 'cancel_order': {
      const { order } = await call('GET', `/shop/admin/orders/by-number/${encodeURIComponent(t.orderNumber)}`);
      return {
        title: `Cancel ${order.orderNumber}`,
        path: `/orders/${order.id}`,
        steps: [
          step('order-actions', 'click', 'Open More actions', `This is order ${order.orderNumber}, ${moneyText(order.grandTotal, order.currency)}.`),
          step('order-cancel', 'click', 'Choose Cancel order', 'You confirm it in the window that opens.'),
        ],
      };
    }
    case 'change_price': {
      const { product } = await call('GET', `/shop/admin/products/${encodeURIComponent(t.productId)}`);
      const variant = (product.variants as Json[]).find((v) => v.id === t.variantId);
      if (!variant) throw new Error('That variant is not on this product.');
      const now = variant.price ? moneyText(variant.price.amount, variant.price.currency) : 'not set';
      return {
        title: `Price ${product.title} at ${text(t.newPriceNaira)}`,
        path: `/products/${product.id}`,
        steps: [
          step('product-variants', 'click', `Open ${variant.sku}`, `Its price is ${now}.`, variant.sku),
          step('price-amount', 'input', 'Enter the new price', `From ${now} to ${text(t.newPriceNaira)}.`, plain(t.newPriceNaira)),
          step('price-confirm', 'click', 'Save variant', 'Customers see the new price straight away.'),
        ],
      };
    }
    case 'create_discount': {
      const value = t.kind === 'percent' ? t.percent : t.kind === 'fixed_amount' ? t.amountNaira : 0;
      if (value === undefined) throw new Error(t.kind === 'percent' ? 'Pass percent.' : 'Pass amountNaira.');
      const label = { percent: 'Percentage', fixed_amount: 'Fixed amount', free_shipping: 'Free delivery' }[t.kind];
      return {
        title: `Create discount ${t.code.toUpperCase()}`,
        path: '/promotions/discounts/new',
        steps: [
          step('discount-code', 'input', 'Enter the code', 'Customers type this at checkout.', t.code.toUpperCase()),
          step('discount-type', 'input', 'Pick the type', `Choose ${label}. It cannot be changed later.`),
          ...(t.kind === 'percent' ? [step('discount-percent', 'input', 'Enter the percentage', `${value}% off.`, String(value))] : []),
          ...(t.kind === 'fixed_amount' ? [step('discount-amount', 'input', 'Enter the amount', `${text(value)} off.`, plain(value))] : []),
          step('discount-save', 'click', 'Save', 'Check dates and limits first. The code works as soon as it is saved.'),
        ],
      };
    }
    case 'quote_print': {
      const { print } = await call('GET', `/shop/admin/prints/${encodeURIComponent(t.printId)}`);
      return {
        title: `Quote ${print.reference} at ${text(t.priceNaira)}`,
        path: `/prints/${print.id}`,
        steps: [
          step('print-files', 'manual', 'Check the model', `${print.spec.quantity} x ${print.spec.name}, ${print.spec.size}.`),
          step('print-price', 'input', 'Enter the price', 'For the whole job, without delivery.', plain(t.priceNaira)),
          step('print-weight', 'input', 'Enter the packed weight', 'In grams. It sets the delivery fee.', String(t.packedWeightGrams)),
          step('print-send', 'click', `Send ${text(t.priceNaira)}`, 'This emails the customer a price they can pay.'),
        ],
      };
    }
    case 'create_promotion':
      return {
        title: 'Create a promotion',
        path: '/promotions/new',
        steps: [step('promotion-new', 'manual', 'Fill in the steps', `${t.what} It stays a draft until you turn it on.`)],
      };
    case 'turn_on_promotion': {
      const id = encodeURIComponent(t.promotionId);
      const [{ promotion }, { launch }] = await Promise.all([
        call('GET', `/marketing/promotions/${id}`),
        call('GET', `/marketing/promotions/${id}/launch`),
      ]);
      if (promotion.status === 'active') throw new Error('That promotion is already on.');
      if (promotion.status === 'archived') throw new Error('That promotion is archived and cannot be turned on again.');
      const linked = [
        ...(launch.banners as Json[]).map((b) => `banner "${b.title}"`),
        ...(launch.posts as Json[]).map((p) => `post "${p.title}"`),
      ];
      const who = launch.everyone ? 'everyone' : `about ${launch.reach} people`;
      return {
        title: `Turn on ${promotion.name}`,
        path: `/promotions/${promotion.id}`,
        steps: [
          step('promotion-switch', 'click', 'Press Turn on', 'This only opens a summary. Nothing is live yet.'),
          step('launch-agree', 'input', 'Read it, then tick the box', `It reaches ${who}.${linked.length ? ` Goes live with it: ${linked.join(', ')}.` : ' No banner or post is linked.'}`),
          step('launch-confirm', 'click', 'Turn it on', `Customers see it ${promotion.startsAt > Date.now() ? 'from its start date' : 'straight away'}.${promotion.endsAt ? '' : ' It has no end date.'}`),
        ],
      };
    }
    case 'pause_promotion': {
      const { promotion } = await call('GET', `/marketing/promotions/${encodeURIComponent(t.promotionId)}`);
      if (promotion.status !== 'active') throw new Error('That promotion is not on.');
      return {
        title: `Pause ${promotion.name}`,
        path: `/promotions/${promotion.id}`,
        steps: [
          step('promotion-switch', 'click', 'Press Pause', 'A window lists what will stop showing.'),
          step('pause-confirm', 'click', 'Confirm', 'The discount and everything linked to it stop right away.'),
        ],
      };
    }
    case 'change_promotion_dates':
    case 'change_promotion_discount': {
      const { promotion } = await call('GET', `/marketing/promotions/${encodeURIComponent(t.promotionId)}`);
      const dates = t.task === 'change_promotion_dates';
      return {
        title: `Change the ${dates ? 'dates' : 'discount'} of ${promotion.name}`,
        path: `/promotions/${promotion.id}`,
        steps: [
          step(dates ? 'promotion-dates' : 'promotion-discount', 'input', dates ? 'Open Dates' : 'Open Discount', t.what),
          step('save-changes', 'click', 'Save', dates ? 'Anything linked that would run past the new end stops with it.' : 'New orders get the new amount.'),
        ],
      };
    }
    case 'change_delivery_prices':
      return {
        title: 'Change delivery prices',
        path: '/settings/shipping',
        steps: [step('shipping-zones', 'manual', 'Open the zone to change', t.what)],
      };
    case 'change_payment_settings':
      return {
        title: 'Change payment settings',
        path: '/settings/payments',
        steps: [step('payment-settings', 'manual', 'Change this setting', t.what)],
      };
    case 'record_manual_sale':
      return {
        title: 'Record a sale',
        path: '/orders/new',
        steps: [
          step('manual-order', 'manual', 'Fill in the sale', t.what),
          step('manual-order-save', 'click', 'Save', 'Check the total first.'),
        ],
      };
    case 'custom':
      return { title: t.title, path: t.path, steps: t.steps };
  }
}

export function registerAdminTools(
  server: McpServer,
  a: { db: Db; call: Call; user: AuthUser; origin: string },
): void {
  const { db, call, user, origin } = a;

  tool(server, 'read_store', {
    description:
      'Read store data. Use order, product and print with an id; order_by_number with an order number. promotion_launch lists everything that goes live when that promotion is turned on, with how many people it reaches. audience_sizes gives the number of people in every rule and saved audience. Useful query keys: orders {status, search, limit, cursor}, products {status, category, limit, cursor}, analytics and discount_analytics {days: 7, 30, 90 or 365, category, product: variant id, source: online or manual, discount: with, without, points, other or code:<CODE>}, heard_from {days}, inventory {belowOnly, threshold}, prints {status: awaiting_file, submitted, quoted, paid, printing, done, shipped, delivered, declined}, returns {view, q}, not_bought {tab, query}. Money is in kobo.',
    input: {
      resource: z.enum(Object.keys(RESOURCES) as [Resource, ...Resource[]]),
      id: Id.optional(),
      query: z.record(z.string().max(40), z.union([z.string().max(2000), z.number(), z.boolean()])).optional(),
    },
    hints: READ,
    run: async ({ resource, id, query }) => {
      let path: string = RESOURCES[resource];
      if (path.includes(':id')) {
        if (!id) throw new Error('This needs an id.');
        path = path.replace(':id', encodeURIComponent(id));
      }
      const params = new URLSearchParams(Object.entries(query ?? {}).map(([k, v]): [string, string] => [k, String(v)]));
      return call('GET', params.size ? `${path}?${params}` : path);
    },
  });

  tool(server, 'update_product_copy', {
    description: 'Change the wording and tags of a product. Prices, stock and visibility are not editable here.',
    input: {
      productId: Id,
      title: z.string().min(1).max(200).optional(),
      overview: z.string().max(500).optional(),
      seoTitle: z.string().max(300).optional(),
      seoDescription: z.string().max(500).optional(),
      tags: z.array(z.string().max(100)).max(64).optional(),
    },
    hints: { ...WRITE, idempotentHint: true },
    run: async ({ productId, ...fields }) => {
      const patch = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
      if (Object.keys(patch).length === 0) throw new Error('Pass at least one field to change.');
      const { product } = await call('PATCH', `/shop/admin/products/${encodeURIComponent(productId)}`, { patch });
      return { updated: Object.keys(patch), product: { id: product.id, title: product.title, revision: product.revision } };
    },
  });

  tool(server, 'update_print_status', {
    description: 'Move a 3D print job along: printing, done, or declined. To price one, use guide_money_action with quote_print.',
    input: { printId: Id, status: z.enum(['printing', 'done', 'declined']) },
    hints: WRITE,
    run: ({ printId, status }) => call('PATCH', `/shop/admin/prints/${encodeURIComponent(printId)}`, { status }),
  });

  tool(server, 'save_banner', {
    description:
      'Create or change a banner or popup, and its rules. A new one is a draft; pass status live to show it. With promotionId it shows only while that promotion is on and goes live with it, so leave status out. Dates are ISO 8601 with an offset, for example 2027-01-05T09:00:00+01:00; null clears one. endsAt cannot be after the promotion ends. Pictures are added in the admin. On a change, only the fields you pass change.',
    input: {
      bannerId: Id.optional(),
      title: z.string().min(1).max(200).optional(),
      message: z.string().max(2000).optional(),
      buttonText: z.string().max(120).optional(),
      buttonLink: z.string().max(2000).optional().describe('A path such as /products, or a full address'),
      placement: z.enum(['popup', 'top_bar']).optional(),
      status: z.enum(['draft', 'live', 'archived']).optional(),
      promotionId: Id.nullable().optional(),
      audienceId: Id.nullable().optional().describe('Popups only. Null means everyone'),
      startsAt: When,
      endsAt: When,
      design: z.enum(POPUP_TEMPLATES).optional().describe('picture_left, picture_top, picture_full, offer (no picture), corner (small, does not block the page)'),
      timesPerPerson: z.number().int().min(1).max(50).nullable().optional().describe('Null means no limit'),
      hoursBetween: z.number().int().min(0).max(2160).optional().describe('0 means every visit'),
      countBy: z.enum(['device', 'account']).optional().describe('account counts a signed-in customer once across all their devices'),
      delaySeconds: z.number().int().min(0).max(300).optional(),
      pages: z.enum(POPUP_PAGES).optional(),
      showEndDate: z.boolean().optional(),
    },
    hints: WRITE,
    run: async (args) => {
      const { banners } = await call('GET', '/marketing/banners');
      const current = args.bannerId ? (banners as Json[]).find((b) => b.id === args.bannerId) : null;
      if (args.bannerId && !current) throw new Error('There is no banner with that id.');
      if (!current && !args.title) throw new Error('Pass a title.');
      const was = popupSettings(current?.popup);
      const popup = {
        template: args.design ?? was.template,
        times: args.timesPerPerson === undefined ? was.times : args.timesPerPerson,
        gapHours: args.hoursBetween ?? was.gapHours,
        countBy: args.countBy ?? was.countBy,
        delaySeconds: args.delaySeconds ?? was.delaySeconds,
        pages: args.pages ?? was.pages,
        showEnd: args.showEndDate ?? was.showEnd,
      };
      const fields = Object.fromEntries(
        Object.entries({
          title: args.title,
          body: args.message,
          ctaText: args.buttonText,
          ctaUrl: args.buttonLink,
          placement: args.placement ?? (current ? undefined : 'popup'),
          promotionId: args.promotionId,
          audienceId: args.audienceId,
          startsAt: epoch(args.startsAt),
          endsAt: epoch(args.endsAt),
          popup,
        }).filter(([, v]) => v !== undefined),
      );
      let { banner } = current
        ? await call('PATCH', `/marketing/banners/${encodeURIComponent(current.id)}`, {
            expectedRevision: current.revision,
            ...fields,
            ...(args.status ? { status: args.status } : {}),
          })
        : await call('POST', '/marketing/banners', fields);
      if (!current && args.status && args.status !== 'draft') {
        ({ banner } = await call('PATCH', `/marketing/banners/${encodeURIComponent(banner.id)}`, {
          expectedRevision: banner.revision,
          status: args.status,
        }));
      }
      return {
        banner,
        showing: deriveBannerStatus(banner, Date.now()),
        rule: banner.placement === 'popup' ? popupLimitWords(popup) : 'Everyone sees it on every page.',
        edit: `${origin}/#/promotions/banners?edit=${banner.id}`,
      };
    },
  });

  tool(server, 'link_post_to_promotion', {
    description:
      'Tie a blog post to a promotion, or untie it. A tied post is on the blog only while the promotion is on, and a draft is published when the promotion is turned on. Get post ids from read_store posts. To tie a banner, use save_banner with promotionId. Tell the user first when the post is already published, because it leaves the blog until the promotion is on.',
    input: { promotionId: Id, post: Id.describe('Post id'), endsAt: When, remove: z.boolean().optional() },
    hints: { ...WRITE, idempotentHint: true },
    run: ({ promotionId, post, endsAt, remove }) => {
      const path = `/marketing/promotions/${encodeURIComponent(promotionId)}/posts/${encodeURIComponent(post)}`;
      return remove ? call('DELETE', path) : call('PUT', path, { endsAt: epoch(endsAt) ?? null });
    },
  });

  tool(server, 'save_audience', {
    description:
      'Create or change a saved audience for promotions and popups, and see how many people are in it. emails replaces the list of extra people.',
    input: {
      audienceId: Id.optional(),
      name: z.string().min(1).max(120).optional(),
      who: z.enum(AUDIENCE_KINDS).optional(),
      emails: z.array(z.string().max(320)).max(500).optional(),
    },
    hints: WRITE,
    run: async ({ audienceId, name, who, emails }) => {
      if (!audienceId && !(name && who)) throw new Error('Pass name and who.');
      const fields = {
        ...(name ? { name } : {}),
        ...(who ? { kind: who } : {}),
        ...(emails ? { members: emails } : {}),
      };
      let audience: Json;
      if (audienceId) {
        const path = `/marketing/audiences/${encodeURIComponent(audienceId)}`;
        const found = await call('GET', path);
        ({ audience } = await call('PATCH', path, { expectedRevision: found.audience.revision, ...fields }));
      } else {
        ({ audience } = await call('POST', '/marketing/audiences', fields));
      }
      const { reach } = await call('GET', '/marketing/audiences/reach');
      return {
        audience: { id: audience.id, name: audience.name, who: audience.kind, emailsAdded: audience.memberCount },
        people: reach.audiences[audience.id] ?? 0,
        note: audience.kind === 'everyone' ? 'New visitors are on top of this number.' : 'An estimate from right now.',
      };
    },
  });

  tool(server, 'guide_money_action', {
    description: `Anything that moves money or changes a price is done by a person, never by this server. This prepares a walkthrough and returns a link that opens the right screen and highlights each control with the values to enter. Give the link to the user. It works for 7 days, only for them. For custom, use these anchors: ${Object.entries(GUIDE_ANCHORS)
      .map(([id, where]) => `${id} (${where})`)
      .join('; ')}.`,
    input: { action: Task },
    hints: WRITE,
    run: async ({ action }) => {
      if (!isAdminRole(user.role)) throw new Error('Only an admin can do this.');
      const guide = await saveGuide(db, user.id, await plan(call, action));
      return {
        guideId: guide.id,
        link: `${origin}/#${guide.path}?guide=${guide.id}`,
        title: guide.title,
        steps: guide.steps,
        note: 'Nothing has happened yet. The user completes it from the link.',
      };
    },
  });
}
