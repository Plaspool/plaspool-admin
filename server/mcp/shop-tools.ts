import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Db } from '../db/client';
import type { Customer } from '../shop/cart/identity/customers';
import { openCartFor } from '../shop/cart/cart/merge';
import { getAddress } from '../shop/cart/checkout/repo';
import { Address as CheckoutAddress } from '../shop/cart/routes/checkout';
import { ADDRESS_MAX_LENGTHS } from '../shop/settings/config';
import { PRINT_FILE_TYPES, PrintSpec, claimLinks, getPrint, getPrintSettings, listPrints, movePrint } from '../shop/prints/repo';
import type { PrintRequest } from '../shop/prints/repo';
import { customerPrint, payForPrint, printCheckout, printLink } from '../shop/prints/service';
import type { CheckoutChange } from '../shop/prints/service';
import { storefrontOrigin } from '../shop/storefront-url';
import { moneyText, openPayment } from './internal';
import type { Call, Json } from './internal';
import type { PromotionOffer } from '../../shared/marketing/promotions';
import type { ShippingQuote } from '../../shared/commerce/ports';
import { PRODUCT_CARD, photosOf, productCards, registerProductCard } from './product-card';
import { READ, WRITE, tool } from './tool';

const max = ADDRESS_MAX_LENGTHS;
const Address = z.object({
  name: z.string().min(1).max(max.name).describe('Who receives it'),
  phone: z.string().min(7).max(max.phone),
  line1: z.string().min(1).max(max.line1).describe('House number and street'),
  line2: z.string().max(max.line2).optional(),
  district: z.string().max(max.district).optional().describe('Area within the city'),
  city: z.string().min(1).max(max.city),
  region: z.string().min(1).max(max.region).describe('State'),
  postalCode: z.string().max(max.postalCode).optional(),
  countryCode: z.string().regex(/^[A-Z]{2}$/).default('NG'),
});

const Slug = z.string().min(1).max(200);
const Reference = z.string().min(3).max(40).describe('Print reference, e.g. P3D-7KQ2MX');

function product(p: Json) {
  return {
    title: p.title,
    slug: p.slug,
    category: p.category,
    overview: p.overview,
    photos: photosOf(p),
    url: `${storefrontOrigin()}/store/products/${p.slug}`,
    bulkDiscounts: p.bulkTiers,
    variants: (p.variants as Json[])
      .filter((v) => v.status === 'active' && v.price)
      .map((v) => ({
        variantId: v.id,
        options: v.optionValues,
        price: moneyText(v.price.amount, v.price.currency),
      })),
  };
}

function cartView(view: Json) {
  return {
    items: (view.lines as Json[]).map((l) => ({
      lineId: l.id,
      title: l.title,
      options: l.optionValues,
      quantity: l.qty,
      unitPrice: l.unit ? moneyText(l.unit.amount, l.unit.currency) : null,
      available: l.available,
    })),
    subtotal: view.preview ? moneyText(view.preview.subtotal.amount, view.preview.subtotal.currency) : null,
    changes: view.changes,
    cartUrl: `${storefrontOrigin()}/cart`,
  };
}

function totalsView(t: Json) {
  const text = (m: Json) => (m ? moneyText(m.amount, m.currency) : null);
  return {
    subtotal: text(t.subtotal),
    delivery: text(t.shippingTotal),
    tax: text(t.taxTotal),
    discount: text(t.discountTotal),
    total: text(t.grandTotal),
  };
}

function discountsView(totals: Json, promotions: PromotionOffer[] | undefined) {
  return {
    applied: totals.discount ? { code: totals.discount.code, automatic: Boolean(totals.promotion) } : null,
    available: (promotions ?? []).map((o) => ({
      promotionId: o.id,
      code: o.code,
      label: o.label,
      saves: moneyText(o.savingMinor),
    })),
  };
}

export function registerShopTools(
  server: McpServer,
  a: { db: Db; call: Call; customer: Customer; apiOrigin: string; prints: boolean },
): void {
  const { db, call, customer } = a;
  registerProductCard(server);
  const findCart = async () => (await openCartFor(db, customer.id, true))?.id ?? null;
  /* An unpaid checkout locks the basket, so editing it means cancelling that checkout first. */
  const editableCart = async () => {
    const cart = await openCartFor(db, customer.id, true);
    if (cart?.status === 'converting') await call('POST', '/shop/checkout/cancel', {}, cart.id);
    return cart?.id ?? null;
  };
  const needCart = async () => {
    const id = await editableCart();
    if (!id) throw new Error('The basket is empty. Add something with add_to_cart first.');
    return id;
  };
  const review = async (id: string) => {
    const { totals, addOns, promotions } = await call('POST', '/shop/checkout/preview', {}, id);
    return { ...totalsView(totals), discounts: discountsView(totals, promotions), extras: addOns };
  };
  const lastAddress = async () =>
    ((await call('GET', '/shop/orders/addresses')).addresses as Json[])[0]?.address as Record<string, unknown> | undefined;

  tool(server, 'search_products', {
    description: 'Find things to buy in the PlaSpool shop (3D printing filament and accessories). Leave query out to browse. Shows each one with its real photo.',
    input: { query: z.string().max(100).optional(), category: z.string().max(100).optional(), cursor: z.string().max(2000).optional() },
    hints: READ,
    run: async ({ query, category, cursor }) => {
      const params = new URLSearchParams({ limit: '50' });
      if (category) params.set('category', category);
      if (cursor) params.set('cursor', cursor);
      const page = await call('GET', `/shop/products?${params}`);
      const words = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
      const items = (page.items as Json[]).filter((p) => {
        const hay = `${p.title} ${p.category} ${(p.tags ?? []).join(' ')} ${JSON.stringify((p.variants as Json[]).map((v) => v.optionValues))}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      return { answer: { products: items.map(product), nextCursor: page.nextCursor }, draw: productCards(items) };
    },
    ui: PRODUCT_CARD,
  });

  tool(server, 'get_product', {
    description: 'One product with its full description, variants and live stock.',
    input: { slug: Slug },
    hints: READ,
    run: async ({ slug }) => {
      const { product: p } = await call('GET', `/shop/products/${encodeURIComponent(slug)}`);
      return {
        answer: { ...product(p), description: String(p.descriptionText ?? '').slice(0, 4000) },
        draw: productCards([p]),
      };
    },
    ui: PRODUCT_CARD,
  });

  tool(server, 'see_offers', {
    description: 'What is on in the shop right now for this customer: offers and announcements, with when they end. Discounts apply by themselves at checkout.',
    input: {},
    hints: READ,
    run: async () => {
      const { banners } = await call('GET', '/marketing/me/banners');
      return {
        offers: (banners as Json[]).map((b) => ({
          title: b.title,
          message: b.body,
          link: b.ctaUrl === null ? null : new URL(b.ctaUrl, `${storefrontOrigin()}/`).href,
          ends: b.endsAt === null ? null : new Date(b.endsAt).toISOString(),
        })),
      };
    },
  });

  tool(server, 'view_cart', {
    description: "The customer's basket. It is the same basket they see on the website when signed in.",
    input: {},
    hints: READ,
    run: async () => {
      const id = await findCart();
      return id ? cartView(await call('GET', '/shop/cart', undefined, id)) : { items: [], subtotal: null };
    },
  });

  tool(server, 'add_to_cart', {
    description: 'Add a variant to the basket. Get variantId from search_products or get_product.',
    input: { variantId: z.string().min(1).max(128), quantity: z.number().int().min(1).max(1000).default(1) },
    hints: WRITE,
    run: async ({ variantId, quantity }) => {
      let id = await editableCart();
      if (!id) id = (await call('POST', '/shop/cart')).cart.id as string;
      return cartView(await call('POST', '/shop/cart/lines', { variantId, qty: quantity }, id));
    },
  });

  tool(server, 'update_cart_item', {
    description: 'Change how many of a basket item there are. Quantity 0 removes it.',
    input: { lineId: z.string().min(1).max(128), quantity: z.number().int().min(0).max(1000) },
    hints: { ...WRITE, destructiveHint: true, idempotentHint: true },
    run: async ({ lineId, quantity }) => {
      const id = await needCart();
      const path = `/shop/cart/lines/${encodeURIComponent(lineId)}`;
      return cartView(
        quantity === 0
          ? await call('DELETE', path, undefined, id)
          : await call('PATCH', path, { qty: quantity }, id),
      );
    },
  });

  tool(server, 'list_saved_addresses', {
    description: 'Addresses this customer has had orders delivered to, most recent first.',
    input: {},
    hints: READ,
    run: () => call('GET', '/shop/orders/addresses'),
  });

  tool(server, 'set_delivery', {
    description:
      'Set where the basket is delivered and how. Leave address out to use the last one they ordered to. Returns the delivery options; the cheapest is chosen unless you pass deliveryOptionId from an earlier result.',
    input: { address: Address.optional(), deliveryOptionId: z.string().max(160).optional() },
    hints: { ...WRITE, idempotentHint: true },
    run: async ({ address, deliveryOptionId }) => {
      const id = await needCart();
      const shipping = address ?? (await lastAddress());
      if (!shipping) throw new Error('There is no saved address. Ask the customer for one and pass it as address.');
      await call('POST', '/shop/checkout/start', undefined, id);
      const { options, refusal } = await call('PUT', '/shop/checkout/addresses', { shipping }, id);
      const sorted = [...(options as ShippingQuote[])].sort((x, y) => x.amount.amount - y.amount.amount);
      const chosen = deliveryOptionId ? sorted.find((o) => o.id === deliveryOptionId) : sorted[0];
      if (!chosen) return { delivered: false, refusal, options: sorted };
      await call('PUT', '/shop/checkout/shipping', { optionId: chosen.id }, id);
      return { deliverTo: shipping, chosen: chosen.label, options: sorted, order: await review(id) };
    },
  });

  tool(server, 'change_discount', {
    description:
      'The best discount the customer qualifies for is applied automatically. Use this only when they want a different one: pass promotionId from review_order, or a code they typed, or none to pay full price. Only one discount applies per order.',
    input: {
      promotionId: z.string().min(1).max(64).optional(),
      code: z.string().trim().min(1).max(64).optional(),
      none: z.literal(true).optional(),
    },
    hints: { ...WRITE, idempotentHint: true },
    run: async ({ promotionId, code, none }) => {
      if ([promotionId, code, none].filter(Boolean).length !== 1) throw new Error('Pass exactly one of promotionId, code or none.');
      const id = await needCart();
      if (code) {
        await call('POST', '/shop/checkout/discount', { code }, id);
      } else {
        /* A typed code outranks the automatic offers, so it has to go before one can be chosen. */
        await call('DELETE', '/shop/checkout/discount', undefined, id);
        await call('PUT', '/shop/checkout/promotion', { promotionId: promotionId ?? null }, id);
      }
      return review(id);
    },
  });

  tool(server, 'review_order', {
    description:
      'The full price before paying: items, delivery, tax, the discount already applied, other discounts they could switch to, and optional extras. Run set_delivery first.',
    input: {},
    hints: { ...WRITE, idempotentHint: true },
    run: async () => review(await needCart()),
  });

  tool(server, 'choose_extra', {
    description: 'Accept or decline an optional extra that review_order listed. Ask the customer first.',
    input: { addOnId: z.string().min(1).max(128), choice: z.enum(['accepted', 'declined']) },
    hints: WRITE,
    run: async ({ addOnId, choice }) =>
      call('PUT', `/shop/checkout/add-ons/${encodeURIComponent(addOnId)}`, { choice }, await needCart()),
  });

  tool(server, 'checkout', {
    description:
      'Lock the price and get a payment link. This does not charge anyone: give paymentUrl to the customer, who pays on the payment provider\'s page. Show them review_order first and only call this once they agree.',
    input: {},
    hints: WRITE,
    run: async () => {
      if (!customer.email) throw new Error('This account has no email address, so it cannot check out.');
      const id = await needCart();
      const address = await getAddress(db, id, 'shipping');
      if (!address) throw new Error('Set where it goes with set_delivery first.');
      const payment = await openPayment(call, { cartId: id, email: customer.email, country: address.countryCode });
      return {
        paymentUrl: payment.url,
        toPay: moneyText(payment.amount, payment.currency),
        ...totalsView(payment.totals),
      };
    },
  });

  tool(server, 'list_orders', {
    description: "The customer's past orders and their status.",
    input: { cursor: z.string().max(2000).optional() },
    hints: READ,
    run: async ({ cursor }) => {
      const page = await call('GET', `/shop/orders?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      return {
        orders: (page.items as Json[]).map(({ order, lines }) => ({
          orderNumber: order.orderNumber,
          status: order.status,
          placedAt: new Date(order.placedAt).toISOString(),
          total: moneyText(order.grandTotal, order.currency),
          items: (lines as Json[]).map((l) => `${l.qty} x ${l.title}`),
        })),
        nextCursor: page.nextCursor,
      };
    },
  });

  tool(server, 'track_order', {
    description: 'One order in full: parcels, courier tracking and the timeline.',
    input: { orderNumber: z.string().min(1).max(64) },
    hints: READ,
    run: async ({ orderNumber }) => {
      const path = `/shop/orders/${encodeURIComponent(orderNumber)}`;
      const [detail, timeline] = await Promise.all([call('GET', path), call('GET', `${path}/events`)]);
      return { ...detail, ...timeline, url: `${storefrontOrigin()}/account/orders/${encodeURIComponent(orderNumber)}` };
    },
  });

  if (!a.prints) return;

  const uploadHelp = async (link: string) => ({
    uploadPage: printLink(link),
    uploadApi: {
      how: `curl -T model.stl "${a.apiOrigin}/api/prints/link/${link}/file?name=model.stl"`,
      note: 'If you hold the file yourself, send it with this. Otherwise give the customer uploadPage.',
    },
    accepts: PRINT_FILE_TYPES,
    maxMegabytes: (await getPrintSettings(db)).maxFileMb,
  });
  const ownPrint = async (reference: string) => {
    const print = await getPrint(db, reference, customer.id);
    await claimLinks(db, [print]);
    return print;
  };
  const printView = (print: PrintRequest) => ({ ...customerPrint(print), page: printLink(print.link) });

  tool(server, 'request_3d_print', {
    description:
      'Ask PlaSpool to 3D print something. Collect material, colour, quantity, finished size, purpose and where to deliver from the customer first; do not guess size. Returns where to upload the model. The shop then sends a price, and nothing is charged until the customer pays it.',
    input: { ...PrintSpec.shape, address: Address.optional().describe('Leave out to use the last address they ordered to') },
    hints: WRITE,
    run: async ({ address, ...raw }) => {
      const spec = PrintSpec.parse(raw);
      const to = address ?? (await lastAddress());
      if (!to) throw new Error('There is no saved address. Ask the customer where to deliver the print.');
      const created = await call('POST', '/shop/prints', { spec, address: to });
      return {
        reference: created.reference,
        status: spec.modelUrl ? 'submitted' : 'awaiting_file',
        ...(await uploadHelp(created.link)),
        next: 'The shop prices it after the file arrives and emails the customer. Check with get_3d_print.',
      };
    },
  });

  tool(server, 'list_3d_prints', {
    description: "The customer's 3D print requests with status and price.",
    input: {},
    hints: READ,
    run: async () => ({ prints: (await listPrints(db, { customerId: customer.id })).map(customerPrint) }),
  });

  tool(server, 'get_3d_print', {
    description: 'One 3D print request. page is where the customer can see the model, follow it and pay.',
    input: { reference: Reference },
    hints: READ,
    run: async ({ reference }) => printView(await ownPrint(reference)),
  });

  tool(server, 'get_3d_print_upload_link', {
    description: 'Where to upload the model for a print whose file is missing or wrong.',
    input: { reference: Reference },
    hints: WRITE,
    run: async ({ reference }) => {
      const print = await ownPrint(reference);
      if (print.status !== 'awaiting_file' && print.status !== 'submitted') {
        throw new Error('The file cannot be changed once the shop has priced it.');
      }
      return uploadHelp(print.link);
    },
  });

  tool(server, 'review_3d_print_price', {
    description:
      'Everything a quoted print costs before paying: the print, delivery, tax and the discount already applied. Pass one change to switch the delivery option, deliver somewhere else, use a discount code, or pick another discount (promotionId, or none).',
    input: {
      reference: Reference,
      deliveryOptionId: z.string().min(1).max(64).optional(),
      address: Address.optional(),
      code: z.string().trim().min(1).max(64).optional(),
      promotionId: z.string().min(1).max(64).optional(),
      none: z.literal(true).optional().describe('Pay without a discount'),
    },
    hints: { ...WRITE, idempotentHint: true },
    run: async ({ reference, deliveryOptionId, address, code, promotionId, none }) => {
      if ([deliveryOptionId, address, code, promotionId, none].filter(Boolean).length > 1) throw new Error('Pass one change at a time.');
      const change: CheckoutChange | undefined = deliveryOptionId
        ? { optionId: deliveryOptionId }
        : address
          ? { address: CheckoutAddress.parse(address) }
          : code
            ? { code }
            : promotionId || none
              ? { promotionId: promotionId ?? null }
              : undefined;
      const view = await printCheckout(db, call, await getPrint(db, reference, customer.id), change);
      return {
        deliverTo: view.address,
        delivery: view.chosen?.label ?? null,
        deliveryOptions: view.options.map((o) => ({ id: o.id, label: o.label, price: moneyText(o.amount.amount, o.amount.currency) })),
        refusal: view.refusal,
        ...(view.totals ? { ...totalsView(view.totals), discounts: discountsView(view.totals, view.promotions) } : {}),
      };
    },
  });

  tool(server, 'pay_for_3d_print', {
    description:
      'Accept a quoted price and get a payment link, delivery and discounts included. This does not charge anyone: the customer pays on the payment provider\'s page. Show them review_3d_print_price first and only call this once they agree.',
    input: { reference: Reference },
    hints: WRITE,
    run: async ({ reference }) => {
      const payment = await payForPrint(db, call, await getPrint(db, reference, customer.id));
      return {
        paymentUrl: payment.url,
        toPay: moneyText(payment.amount, payment.currency),
        deliveryMethod: payment.delivery,
        ...totalsView(payment.totals),
      };
    },
  });

  tool(server, 'cancel_3d_print', {
    description: 'Cancel a 3D print request that has not been paid for.',
    input: { reference: Reference },
    hints: { ...WRITE, destructiveHint: true },
    run: async ({ reference }) =>
      customerPrint(await movePrint(db, await getPrint(db, reference, customer.id), 'cancelled')),
  });
}
