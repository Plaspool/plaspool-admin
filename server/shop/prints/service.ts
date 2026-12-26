import { z } from 'zod';
import { moneyText, openPayment } from '../../mcp/internal';
import type { Call, Json } from '../../mcp/internal';
import type { Db } from '../../db/client';
import type { Mailer } from '../../mail/port';
import { button, esc, h1, p, shell } from '../../mail/brand';
import { adminOrigin } from '../../admin-url';
import { BadRequestError } from '../../repo/errors';
import { createCart, addLine, getCart } from '../cart/cart/repo';
import { getAddress } from '../cart/checkout/repo';
import { Address } from '../cart/routes/checkout';
import { getNotificationSettings } from '../notifications/repo';
import { resolveRecipients } from '../orders/staff-mail';
import { storefrontOrigin } from '../storefront-url';
import type { ShippingQuote } from '../../../shared/commerce/ports';
import type { PromotionOffer } from '../../../shared/marketing/promotions';
import { setPrintAddress, setPrintCart } from './repo';
import type { PrintRequest } from './repo';

export const printLink = (link: string) => `${storefrontOrigin()}/print/${link}`;

/** What the customer may see. The storage key and the ids behind checkout stay here. */
export function customerPrint(print: PrintRequest) {
  return {
    reference: print.reference,
    status: print.stage,
    spec: print.spec,
    fileName: print.fileName,
    quote: print.quoteAmount === null ? null : {
      amountMinor: print.quoteAmount,
      text: moneyText(print.quoteAmount),
      readyInDays: print.leadDays,
    },
    note: print.quoteNote,
    orderNumber: print.orderNumber,
    createdAt: print.createdAt,
  };
}

/** One change the customer can make to what they are about to pay. */
export const CheckoutChange = z.union([
  z.object({ optionId: z.string().min(1).max(64) }).strict(),
  z.object({ code: z.string().trim().min(1).max(64) }).strict(),
  z.object({ removeCode: z.literal(true) }).strict(),
  z.object({ promotionId: z.string().min(1).max(64).nullable() }).strict(),
  z.object({ address: Address }).strict(),
]);
export type CheckoutChange = z.infer<typeof CheckoutChange>;

/** A print is bought on its own, from a cart holding only its quote. */
async function openPrintCart(db: Db, call: Call, print: PrintRequest): Promise<string> {
  if (print.orderNumber) throw new BadRequestError('already_paid');
  if (print.status !== 'quoted' || !print.variantId || !print.customerEmail) throw new BadRequestError('not_quoted');
  const held = print.cartId ? await getCart(db, print.cartId) : null;
  if (held?.status === 'open') return held.id;
  if (held?.status === 'converting') {
    await call('POST', '/shop/checkout/cancel', {}, held.id);
    return held.id;
  }
  const cart = await createCart(db, { currency: 'NGN', customerId: print.customerId });
  await addLine(db, { cartId: cart.id, variantId: print.variantId, qty: 1 });
  await setPrintCart(db, print.id, cart.id);
  return cart.id;
}

/** Everything the customer pays for a quoted print: the print, delivery, tax and whichever discount applies. */
export async function printCheckout(db: Db, call: Call, print: PrintRequest, change?: CheckoutChange) {
  const cartId = await openPrintCart(db, call, print);
  const put = (path: string, body: unknown) => call('PUT', path, body, cartId);

  let address: object = print.address;
  if (change && 'address' in change) {
    address = change.address;
    await put('/shop/checkout/addresses', { shipping: address });
    await setPrintAddress(db, print.id, address);
  } else if (!(await getAddress(db, cartId, 'shipping'))) {
    await put('/shop/checkout/addresses', { shipping: address });
  }
  const offer = await call('GET', '/shop/checkout/shipping-options', undefined, cartId);
  const options = [...(offer.options as ShippingQuote[])].sort((x, y) => x.amount.amount - y.amount.amount);

  if (change && 'code' in change) {
    await call('POST', '/shop/checkout/discount', { code: change.code }, cartId);
  } else if (change && ('promotionId' in change || 'removeCode' in change)) {
    /* A typed code outranks the automatic offers, so it has to go before one can be chosen. */
    await call('DELETE', '/shop/checkout/discount', undefined, cartId);
    if ('promotionId' in change) await put('/shop/checkout/promotion', { promotionId: change.promotionId });
  }

  const preview = () => call('POST', '/shop/checkout/preview', {}, cartId);
  const base = { cartId, address, options, refusal: offer.refusal ?? null };
  if (options.length === 0) return { ...base, chosen: null, totals: null as Json, promotions: [] as PromotionOffer[] };

  const wanted = change && 'optionId' in change ? change.optionId : null;
  let priced = wanted || (change && 'address' in change) ? null : await preview().catch(() => null);
  let chosen = options.find((o) => o.id === (wanted ?? priced?.totals.shipping?.id));
  if (!chosen || wanted) {
    if (wanted && !chosen) throw new BadRequestError('optionId');
    chosen ??= options[0]!;
    await put('/shop/checkout/shipping', { optionId: chosen.id });
    priced = null;
  }
  priced ??= await preview();
  return { ...base, chosen, totals: priced.totals, promotions: (priced.promotions ?? []) as PromotionOffer[] };
}

export type PrintCheckout = Awaited<ReturnType<typeof printCheckout>>;

export async function payForPrint(db: Db, call: Call, print: PrintRequest) {
  const { cartId, chosen, address } = await printCheckout(db, call, print);
  if (!chosen) throw new BadRequestError('no_delivery_to_address');
  await call('POST', '/shop/checkout/start', undefined, cartId);
  const payment = await openPayment(call, {
    cartId,
    email: print.customerEmail!,
    country: (address as { countryCode?: string }).countryCode ?? null,
  });
  return { ...payment, delivery: chosen.label };
}

async function send(mailer: Mailer, to: string, subject: string, line: string, label: string, url: string) {
  await mailer
    .send({
      to,
      subject,
      text: `${line}\n\n${label}: ${url}`,
      html: shell({ title: subject, body: h1(subject) + p(esc(line)) + button(label, url) }),
    })
    .catch((cause: unknown) => {
      console.error('[prints] mail failed', cause instanceof Error ? cause.name : 'unknown');
    });
}

export async function mailStaffAboutPrint(db: Db, mailer: Mailer, print: PrintRequest): Promise<void> {
  const settings = await getNotificationSettings(db);
  if (!settings?.notifyOnOrder) return;
  const recipients = await resolveRecipients(db, settings.orderRecipients, settings.notifyTeam);
  const url = `${adminOrigin(process.env.APP_ORIGINS?.split(',')[0])}/#/prints/${print.id}`;
  const line = `${print.spec.quantity} x ${print.spec.name} in ${print.spec.colour} ${print.spec.material}. It needs a price.`;
  await Promise.all(recipients.map((to) => send(mailer, to, `3D print request ${print.reference}`, line, 'Open the request', url)));
}

/** Shipping is not here: the order's own emails cover it, tracking included. */
export async function mailCustomerAboutPrint(mailer: Mailer, print: PrintRequest): Promise<void> {
  if (!print.customerEmail) return;
  const { name } = print.spec;
  const note = print.quoteNote ? ` ${print.quoteNote}` : '';
  const ready = print.leadDays ? ` Ready about ${print.leadDays} ${print.leadDays === 1 ? 'day' : 'days'} after you pay.` : '';
  const mail: Partial<Record<PrintRequest['stage'], [subject: string, line: string, label: string]>> = {
    submitted: ['We have your 3D print request', `We're looking at ${name} and will email you a price. Nothing is charged until you accept it.`, 'View your request'],
    quoted: ['Your 3D print price', `${name} will cost ${moneyText(print.quoteAmount ?? 0)}, plus delivery.${ready}${note}`, 'Review and pay'],
    printing: ["We're printing your order", `${name} is on the printer.`, 'Follow your print'],
    done: ['Your 3D print is ready', `${name} is finished and being packed. We'll email you again when it ships.`, 'View your print'],
    declined: ["We can't print this one", `Sorry, we can't print ${name}.${note}`, 'View your request'],
  };
  const found = mail[print.stage];
  if (!found) return;
  await send(mailer, print.customerEmail, `${found[0]} (${print.reference})`, found[1], found[2], printLink(print.link));
}
