import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AuthUser } from '../../shared/types';
import { isAdminRole } from '../../shared/roles';
import { GUIDE_ANCHORS } from '../../shared/guides';
import { deriveBannerStatus } from '../../shared/marketing/banners';
import { POPUP_PAGES, POPUP_TEMPLATES, popupLimitWords, popupSettings } from '../../shared/marketing/popups';
import { AUDIENCE_KINDS } from '../marketing/schema';
import type { Db } from '../db/client';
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

const Id = z.string().min(1).max(128);
const When = z.iso.datetime({ offset: true }).nullable().optional();
const epoch = (value: string | null | undefined) => (value ? Date.parse(value) : value);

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
