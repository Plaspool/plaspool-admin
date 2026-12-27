import { z } from 'zod';
import { GUIDE_ANCHOR_IDS } from '../../shared/guides';
import type { GuideStep } from '../../shared/guides';
import { HOW_TO, HOW_TO_IDS } from './how-to';
import { moneyText } from './internal';
import type { Call, Json } from './internal';

const Naira = z.number().positive().max(100_000_000);
const Id = z.string().min(1).max(128);
const What = z.string().min(1).max(300);

export const Task = z.discriminatedUnion('task', [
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
  z.object({ task: z.literal('set_cost_price'), productId: Id, variantId: Id, costNaira: Naira.optional() }),
  z.object({ task: z.literal('change_stock'), productId: Id, variantId: Id, newStock: z.number().int().min(0).max(1_000_000) }),
  z.object({ task: z.literal('edit_product'), productId: Id, what: What }),
  z.object({ task: z.literal('send_order'), orderNumber: Id }),
  z.object({ task: z.literal('change_order_item'), orderNumber: Id, item: What.describe('The item to swap, by its name on the order'), changeTo: What }),
  z.object({ task: z.literal('book_courier'), orderNumber: Id }),
  z.object({ task: z.literal('change_manual_sale'), orderNumber: Id, change: z.enum(['edit', 'void']), what: What.optional() }),
  z.object({ task: z.literal('decide_application'), promotionId: Id, email: z.string().min(3).max(320), decision: z.enum(['approve', 'decline', 'remove', 'add_back', 'add']) }),
  z.object({ task: z.literal('email_promotion'), promotionId: Id }),
  z.object({ task: z.literal('spool_return'), returnId: Id, step: z.enum(['inspect', 'costs', 'reject', 'cancel']), what: What.optional().describe('What to enter, such as how many were accepted') }),
  z.object({ task: z.literal('give_points'), email: z.string().min(3).max(320), points: z.number().int(), reason: z.string().max(300).optional() }),
  z.object({ task: z.literal('how_to'), what: z.enum(HOW_TO_IDS), note: z.string().max(300).optional().describe('The values to enter, in plain words') }),
  z.object({
    task: z.literal('custom'),
    title: z.string().min(1).max(120),
    path: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).max(200).describe('Admin screen, e.g. /products/<id>'),
    steps: z
      .array(
        z.object({
          anchor: z.enum(GUIDE_ANCHOR_IDS),
          target: z.string().max(120).optional().describe('For field, button, section and row: the words that pick out which one'),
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
export type Task = z.infer<typeof Task>;

const plain = (naira: number) => (Number.isInteger(naira) ? String(naira) : naira.toFixed(2));
const text = (naira: number) => moneyText(Math.round(naira * 100));

const step = (
  anchor: GuideStep['anchor'],
  advance: GuideStep['advance'],
  title: string,
  body: string,
  value?: string,
): GuideStep => ({ anchor, advance, title, body, ...(value ? { value } : {}) });

/** From a product page to the window where one version's price and cost price are typed. */
const openVariant = (productId: string, sku: string): GuideStep[] => [
  { ...step('button', 'click', 'Open this menu', 'The three dots at the end of the row.'), target: `Actions for ${sku}`, path: `/products/${productId}` },
  { ...step('button', 'click', 'Choose Edit variant', ''), target: 'Edit variant' },
];

export const costSteps = (v: { productId: string; sku: string; name: string }, costNaira?: number): GuideStep[] => [
  ...openVariant(v.productId, v.sku),
  {
    ...step('field', 'input', 'Enter the cost price', `What one ${v.name} costs you. Customers never see it.`, costNaira ? plain(costNaira) : undefined),
    target: 'Cost price',
  },
  step('price-confirm', 'click', 'Save it', 'Your profit updates straight away.'),
];

export interface Plan {
  title: string;
  path: string;
  steps: GuideStep[];
}

export async function plan(call: Call, t: Task): Promise<Plan> {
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
          step('order-refund', 'click', 'Choose Refund payment', 'Nothing is refunded yet.'),
          step('refund-amount', 'input', 'Enter the amount', 'Check it matches what you agreed.', plain(t.amountNaira)),
          ...(t.reason ? [step('refund-reason', 'input', 'Add the reason', 'Only your team sees this.', t.reason)] : []),
          step('refund-confirm', 'click', `Refund ${text(t.amountNaira)}`, 'This sends the money back. It cannot be undone.'),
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
          step('order-cancel', 'click', 'Choose Cancel order', 'Nothing is cancelled yet.'),
          step('screen', 'manual', 'Confirm it in the window', 'Then press Done here.'),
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
          ...openVariant(product.id, variant.sku),
          step('price-amount', 'input', 'Enter the new price', `From ${now} to ${text(t.newPriceNaira)}.`, plain(t.newPriceNaira)),
          step('price-confirm', 'click', 'Save it', 'Customers see it straight away.'),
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
          step('discount-save', 'click', 'Save', 'The code works as soon as it is saved.'),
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
    case 'set_cost_price': {
      const { product } = await call('GET', `/shop/admin/products/${encodeURIComponent(t.productId)}`);
      const variant = (product.variants as Json[]).find((v) => v.id === t.variantId);
      if (!variant) throw new Error('That variant is not on this product.');
      return {
        title: `Add a cost price for ${product.title}`,
        path: `/products/${product.id}`,
        steps: costSteps({ productId: product.id, sku: variant.sku, name: product.title }, t.costNaira),
      };
    }
    case 'change_stock': {
      const { product } = await call('GET', `/shop/admin/products/${encodeURIComponent(t.productId)}`);
      const variant = (product.variants as Json[]).find((v) => v.id === t.variantId);
      if (!variant) throw new Error('That variant is not on this product.');
      return {
        title: `Set the stock of ${product.title}`,
        path: `/products/${product.id}`,
        steps: [
          { ...step('button', 'click', 'Press the stock number', `${variant.available ?? 0} available now.`), target: `Adjust stock of ${variant.sku}` },
          { ...step('field', 'input', 'Enter the new number', 'This is how many customers can buy.', String(t.newStock)), target: 'Set available to' },
          { ...step('button', 'click', 'Save', 'The shop shows it straight away.'), target: 'Save' },
        ],
      };
    }
    case 'edit_product': {
      const { product } = await call('GET', `/shop/admin/products/${encodeURIComponent(t.productId)}`);
      return {
        title: `Edit ${product.title}`,
        path: `/products/${product.id}`,
        steps: [step('screen', 'manual', 'Make the change', t.what), step('save-changes', 'click', 'Save', 'The shop shows it straight away.')],
      };
    }
    case 'send_order': {
      const { order } = await call('GET', `/shop/admin/orders/by-number/${encodeURIComponent(t.orderNumber)}`);
      if (order.status !== 'paid' && order.status !== 'partially_refunded') throw new Error(`Order ${order.orderNumber} is ${String(order.status).replace(/_/g, ' ')}, so there is nothing to send.`);
      return {
        title: `Send out ${order.orderNumber}`,
        path: `/orders/${order.id}`,
        steps: [
          { ...step('button', 'click', 'Press Send out items', `This is for ${order.email}.`), target: 'Send out items' },
          step('screen', 'manual', 'Check what goes in the parcel', 'Finish in the window, then press Done here.'),
        ],
      };
    }
    case 'change_order_item': {
      const { order, lines } = await call('GET', `/shop/admin/orders/by-number/${encodeURIComponent(t.orderNumber)}`);
      if (order.source === 'manual') throw new Error('This sale was recorded by hand. Use change_manual_sale.');
      const wanted = t.item.toLowerCase();
      const found = (lines as Json[]).filter((l) => l.title.toLowerCase().includes(wanted));
      if (found.length !== 1) throw new Error(`Pick one item: ${(lines as Json[]).map((l) => l.title).join('; ')}.`);
      return {
        title: `Change an item on ${order.orderNumber}`,
        path: `/orders/${order.id}`,
        steps: [
          { ...step('button', 'click', 'Press Change', 'Only items that are not packed yet can change.'), target: `Change ${found[0].title}` },
          step('screen', 'manual', 'Choose the new item', `${t.changeTo} You can email the customer from the same window.`),
        ],
      };
    }
    case 'book_courier': {
      const { order, fulfillments } = await call('GET', `/shop/admin/orders/by-number/${encodeURIComponent(t.orderNumber)}`);
      if (!fulfillments?.length) throw new Error('Nothing is packed yet. Use send_order first.');
      return {
        title: `Book a courier for ${order.orderNumber}`,
        path: `/orders/${order.id}`,
        steps: [{ ...step('section', 'manual', 'Press Book on the parcel', 'You see the courier’s price before anything is booked.'), target: 'Parcels' }],
      };
    }
    case 'change_manual_sale': {
      const { order } = await call('GET', `/shop/admin/orders/by-number/${encodeURIComponent(t.orderNumber)}`);
      if (order.source !== 'manual') throw new Error('Only a sale recorded by hand can be edited or voided. For an online order use change_order_item, refund_order or cancel_order.');
      return t.change === 'edit'
        ? {
            title: `Edit ${order.orderNumber}`,
            path: `/orders/${order.id}/edit`,
            steps: [
              step('manual-order', 'manual', 'Change the sale', t.what ?? 'Customer, items or amounts.'),
              step('manual-order-save', 'click', 'Save', 'Check the total first.'),
            ],
          }
        : {
            title: `Void ${order.orderNumber}`,
            path: `/orders/${order.id}`,
            steps: [step('screen', 'manual', 'Open More actions and choose Void order', 'It comes out of your sales. A window asks you to confirm.')],
          };
    }
    case 'decide_application': {
      const id = encodeURIComponent(t.promotionId);
      const [{ promotion }, { grants }] = await Promise.all([
        call('GET', `/marketing/promotions/${id}`),
        call('GET', `/marketing/promotions/${id}/grants`),
      ]);
      const email = t.email.trim().toLowerCase();
      const grant = (grants as Json[]).find((g) => g.customerEmail === email);
      if (t.decision === 'add') {
        if (grant) throw new Error(`They already have an application: ${grant.status}.`);
        return {
          title: `Add ${email} to ${promotion.name}`,
          path: `/promotions/${promotion.id}/members`,
          steps: [
            { ...step('button', 'click', 'Press Add a member', ''), target: 'Add a member' },
            { ...step('field', 'input', 'Enter their email', 'They get this promotion straight away.', email), target: 'Email address' },
            step('screen', 'manual', 'Save it', 'Then press Done here.'),
          ],
        };
      }
      if (!grant) throw new Error('That person has not applied.');
      const button = { approve: 'Approve', decline: 'Decline', remove: 'Remove', add_back: 'Add back' }[t.decision];
      const allowed: Record<string, string[]> = { pending: ['approve', 'decline'], approved: ['remove'], rejected: ['approve'], suspended: ['add_back'] };
      if (!allowed[grant.status]?.includes(t.decision)) throw new Error(`Their application is ${grant.status}, so ${button} is not offered.`);
      return {
        title: `${button} ${email}`,
        path: `/promotions/${promotion.id}/members`,
        steps: [
          { ...step('row', 'manual', 'Read what they sent', `Then press ${button} on their card.`), target: email },
        ],
      };
    }
    case 'email_promotion': {
      const { promotion } = await call('GET', `/marketing/promotions/${encodeURIComponent(t.promotionId)}`);
      if (promotion.status !== 'active') throw new Error('Turn the promotion on first.');
      return {
        title: `Email people about ${promotion.name}`,
        path: `/promotions/${promotion.id}`,
        steps: [{ ...step('button', 'click', 'Press Send emails', 'Nobody gets the same email twice.'), target: 'Send emails' }],
      };
    }
    case 'spool_return': {
      const { request } = await call('GET', `/marketing/returns/${encodeURIComponent(t.returnId)}`);
      const button = { inspect: 'Inspect…', costs: 'What it cost…', reject: 'Reject…', cancel: 'Cancel…' }[t.step];
      if (t.step !== 'costs' && !request.allowedActions.includes(t.step)) {
        throw new Error(`That pickup is ${request.status}. What it allows now: ${request.allowedActions.join(', ') || 'nothing'}.`);
      }
      const body = {
        inspect: 'Enter how many you accept. Saving gives the customer their points.',
        costs: 'Enter what this pickup cost you.',
        reject: 'The customer gets no points.',
        cancel: 'The pickup will not happen.',
      }[t.step];
      return {
        title: `${button.replace('…', '')}: ${request.customerEmail}`,
        path: '/spools',
        steps: [
          { ...step('row', 'click', 'Open this pickup', `${request.qtyDeclared} declared.`), target: request.customerEmail },
          { ...step('button', 'click', `Press ${button}`, ''), target: button },
          step('screen', 'manual', 'Finish in the window', t.what ? `${t.what} ${body}` : body),
        ],
      };
    }
    case 'give_points': {
      if (t.points === 0) throw new Error('Pass how many points, or a minus number to take some away.');
      return {
        title: `${t.points > 0 ? 'Give' : 'Take'} ${Math.abs(t.points)} points`,
        path: '/promotions/points',
        steps: [
          { ...step('button', 'click', 'Press Add points', 'Only the owner can do this.'), target: 'Add points' },
          { ...step('field', 'input', 'Enter their email', '', t.email), target: 'Customer email' },
          { ...step('field', 'input', 'Enter the points', 'A minus number takes points away.', String(t.points)), target: 'Points' },
          ...(t.reason ? [{ ...step('field', 'input', 'Add the reason', '', t.reason), target: 'Reason (optional)' }] : []),
          step('screen', 'manual', 'Check it, then save', 'The customer gets an email when you add points.'),
        ],
      };
    }
    case 'how_to': {
      const { domain: _domain, ...guide } = HOW_TO[t.what];
      const [first, ...rest] = guide.steps;
      return { ...guide, steps: t.note ? [{ ...first!, body: `${t.note} ${first!.body}` }, ...rest] : guide.steps };
    }
    case 'custom':
      return { title: t.title, path: t.path, steps: t.steps };
  }
}
