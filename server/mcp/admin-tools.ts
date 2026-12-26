import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { AuthUser } from '../../shared/types';
import { isAdminRole } from '../../shared/roles';
import { GUIDE_ANCHORS, GUIDE_ANCHOR_IDS } from '../../shared/guides';
import type { GuideStep } from '../../shared/guides';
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
  marketing: '/marketing/summary',
  delivery_zones: '/shop/admin/shipping-zones',
  prints: '/shop/admin/prints',
  print: '/shop/admin/prints/:id',
  audit: '/shop/admin/audit',
} as const;
type Resource = keyof typeof RESOURCES;

const Naira = z.number().positive().max(100_000_000);
const Id = z.string().min(1).max(128);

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
      'Read store data. Use order, product and print with an id; order_by_number with an order number. Useful query keys: orders {status, search, limit, cursor}, products {status, category, limit, cursor}, analytics and discount_analytics {days: 7, 30, 90 or 365, category, product: variant id, source: online or manual, discount: with, without, points, other or code:<CODE>}, heard_from {days}, inventory {belowOnly, threshold}, prints {status: awaiting_file, submitted, quoted, paid, printing, done, shipped, delivered, declined}, returns {view, q}, not_bought {tab, query}. Money is in kobo.',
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
