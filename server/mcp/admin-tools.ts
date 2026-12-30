import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AuthUser } from '../../shared/types';
import { isAdminRole } from '../../shared/roles';
import { GUIDE_ANCHORS } from '../../shared/guides';
import { deriveBannerStatus } from '../../shared/marketing/banners';
import { POPUP_PAGES, POPUP_TEMPLATES, popupLimitWords, popupSettings } from '../../shared/marketing/popups';
import { AUDIENCE_KINDS } from '../marketing/schema';
import type { Db } from '../db/client';
import { registerConfirmedTools } from './confirmed-tools';
import { saveGuide } from './guides';
import type { Call, Json } from './internal';
import { Task, plan } from './plans';
import { READ, WRITE, tool } from './tool';

/* The only paths this server reads. `:id` marks the ones that need an id. */
export const RESOURCES = {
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
  customer: '/shop/admin/customers/profile/:id',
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
  applications: '/marketing/promotions/:id/grants',
  promotion_history: '/marketing/promotions/:id/events',
  points: '/marketing/customers',
  customer_points: '/marketing/customers/:id',
  points_history: '/marketing/customers/:id/ledger',
  return: '/marketing/returns/:id',
  returns_analytics: '/marketing/returns/analytics',
  order_changes: '/shop/admin/orders/:id/revisions',
  shipping_matches: '/shop/admin/shipping-matches',
  sent_emails: '/shop/admin/emails',
  email_templates: '/admin/email/templates',
  email_template: '/admin/email/templates/:id',
  currencies: '/shop/admin/payments/currency',
  variant_currency_prices: '/shop/admin/variants/:id/multipliers',
  review_replies: '/shop/reviews/:id/replies',
  post_versions: '/posts/:id/revisions',
  blog_categories: '/categories',
  collection_areas: '/marketing/areas',
  bulk_discount: '/shop/admin/bulk-tiers',
  affiliates: '/marketing/affiliates',
  affiliate: '/marketing/affiliates/people/:id',
} as const;
type Resource = keyof typeof RESOURCES;

const Id = z.string().min(1).max(128);
const When = z.iso.datetime({ offset: true }).nullable().optional();
const epoch = (value: string | null | undefined) => (value ? Date.parse(value) : value);

export function registerAdminTools(
  server: McpServer,
  a: { db: Db; call: Call; user: AuthUser; origin: string },
): void {
  const { db, call, user, origin } = a;
  registerConfirmedTools(server, { call, user });

  tool(server, 'read_store', {
    description:
      'Read store data. Use order, product and print with an id; order_by_number with an order number. promotion_launch lists everything that goes live when that promotion is turned on, with how many people it reaches. audience_sizes gives the number of people in every rule and saved audience. Useful query keys: orders {status, search, limit, cursor}, products {status, category, limit, cursor}, analytics and discount_analytics {days: 7, 30, 90 or 365, category, product: variant id, source: online or manual, discount: with, without, points, other or code:<CODE>}, heard_from {days}, inventory {belowOnly, threshold}, prints {status: awaiting_file, submitted, quoted, paid, printing, done, shipped, delivered, declined}, returns {view: needs_action, requested, scheduled, collected, received, done or all, q}, returns_analytics {range}, applications {status: pending, approved, rejected, suspended}, not_bought {tab, query}, customers {query, sort: newest, oldest, orders_high, orders_low, spent_high, spent_low, name_az or name_za, reviews: left, waiting or none}. affiliates gives everyone in the affiliate programme, their points, payout requests and the programme settings; affiliate takes an email as id. customer takes an email as id and gives their orders and reviews. applications and promotion_history take a promotion id, customer_points and points_history take an email as id. Money is in kobo.',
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
      const found = await call('GET', params.size ? `${path}?${params}` : path);
      if (resource === 'collection_areas') {
        return { areas: (found.areas as Json[]).filter((x) => x.active).map((x) => ({ areaId: x.id, name: x.name, state: x.region })) };
      }
      if (resource !== 'email_templates') return found;
      return { templates: (found.items as Json[]).map(({ html: _html, text: _text, ...template }) => template) };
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
        edit: `${origin}/#/promotions/banners/${banner.id}`,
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

  tool(server, 'update_spool_return', {
    description:
      'Move a spool pickup along. schedule sets or changes the day and driver and emails the customer; collect when the driver has them; receive when they reach the shop; note adds a note. Checking, refusing or cancelling is finish_spool_return.',
    input: {
      returnId: Id,
      step: z.enum(['schedule', 'collect', 'receive', 'note']),
      pickupAt: z.iso.datetime({ offset: true }).optional().describe('For schedule'),
      driverName: z.string().max(200).optional(),
      driverPhone: z.string().max(200).optional(),
      pickupAddress: z.string().max(1000).optional(),
      note: z.string().max(1000).optional(),
    },
    hints: WRITE,
    run: async ({ returnId, step, pickupAt, driverName, driverPhone, pickupAddress, note }) => {
      const path = `/marketing/returns/${encodeURIComponent(returnId)}`;
      if (step === 'note') {
        if (!note) throw new Error('Pass the note.');
        return call('POST', `${path}/notes`, { note });
      }
      if (step === 'schedule' && !pickupAt) throw new Error('Pass pickupAt.');
      const { request } = await call('GET', path);
      return call('POST', `${path}/${step}`, {
        expectedRevision: request.revision,
        ...(note ? { note } : {}),
        ...(step === 'schedule'
          ? {
              pickupAt: Date.parse(pickupAt!),
              ...(driverName ? { driverName } : {}),
              ...(driverPhone ? { driverPhone } : {}),
              ...(pickupAddress ? { pickupAddress } : {}),
            }
          : {}),
      });
    },
  });

  tool(server, 'add_spool_return', {
    description: 'Record a spool pickup for a customer who asked by phone or chat. Get areaId from read_store collection_areas: without one the pickup can never pay points.',
    input: {
      email: z.string().min(3).max(320),
      areaId: Id,
      quantity: z.number().int().min(1).max(100_000),
      customerName: z.string().max(200).optional(),
      customerPhone: z.string().max(200).optional(),
      pickupAddress: z.string().max(1000).optional(),
      note: z.string().max(1000).optional(),
    },
    hints: WRITE,
    run: ({ quantity, areaId, ...rest }) =>
      call('POST', '/marketing/returns', {
        qtyDeclared: quantity,
        serviceAreaId: areaId,
        ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
      }),
  });

  tool(server, 'update_parcel', {
    description:
      'Add tracking to a parcel, or mark it shipped or delivered. Get parcelId from the fulfillments of read_store order. Marking it shipped emails the customer the carrier and tracking number, which cannot be changed after, so confirm them first. To pack one use send_order in guide_money_action, and to book a courier use courier.',
    input: {
      parcelId: Id,
      status: z.enum(['shipped', 'delivered']).optional(),
      carrier: z.string().max(300).optional(),
      trackingNumber: z.string().max(300).optional(),
    },
    hints: WRITE,
    run: ({ parcelId, ...fields }) =>
      call(
        'PATCH',
        `/shop/admin/fulfillments/${encodeURIComponent(parcelId)}`,
        Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
      ),
  });

  tool(server, 'reply_to_review', {
    description: 'Post a public reply from the shop under a review that is already approved. Show the user the exact words and get their yes first.',
    input: { reviewId: Id, reply: z.string().trim().min(2).max(2000), replyingTo: Id.optional().describe('Reply id, to answer a reply') },
    hints: WRITE,
    run: ({ reviewId, reply, replyingTo }) =>
      call('POST', `/shop/reviews/${encodeURIComponent(reviewId)}/staff-replies`, {
        body: reply,
        ...(replyingTo ? { parentId: replyingTo } : {}),
      }),
  });

  tool(server, 'ask_for_review', {
    description: 'Email one customer to ask for a review of the last order they were sent. At most once a week each; it refuses if they already left one. Get a yes from the user first.',
    input: { email: z.email().max(320) },
    hints: WRITE,
    run: ({ email }) => call('POST', `/shop/admin/customers/profile/${encodeURIComponent(email)}/ask-for-review`),
  });

  tool(server, 'make_review_link', {
    description: 'A link for one order that lets that customer review what they bought after they sign in with any email. Send it only to them.',
    input: { orderId: Id },
    hints: WRITE,
    run: ({ orderId }) => call('POST', `/shop/admin/orders/${encodeURIComponent(orderId)}/review-link`),
  });

  tool(server, 'guide_money_action', {
    description: `Anything that moves money or changes a price is done by a person, never by this server. This prepares a walkthrough and returns a link that opens the right screen and highlights each control with the values to enter. Give the link to the user. It works for 7 days, only for them. set_cost_price, change_stock, edit_product and send_order guide those too, and how_to opens any other screen where something is created or changed. For custom, use these anchors: ${Object.entries(GUIDE_ANCHORS)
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
