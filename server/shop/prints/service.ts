import { moneyText, openPayment } from '../../mcp/internal';
import type { Call, Json } from '../../mcp/internal';
import type { Db } from '../../db/client';
import type { Mailer } from '../../mail/port';
import { button, esc, h1, p, shell } from '../../mail/brand';
import { adminOrigin } from '../../admin-url';
import { BadRequestError } from '../../repo/errors';
import { createCart, addLine, getCart } from '../cart/cart/repo';
import { getNotificationSettings } from '../notifications/repo';
import { resolveRecipients } from '../orders/staff-mail';
import { storefrontOrigin } from '../storefront-url';
import type { ShippingQuote } from '../../../shared/commerce/ports';
import { setPrintCart } from './repo';
import type { PrintRequest } from './repo';

export const printLink = (link: string) => `${storefrontOrigin()}/print/${link}`;

/** What the customer may see. The storage key and the ids behind checkout stay here. */
export function customerPrint(print: PrintRequest) {
  return {
    reference: print.reference,
    status: print.orderNumber && print.status === 'quoted' ? 'paid' : print.status,
    spec: print.spec,
    fileName: print.fileName,
    quote: print.quoteAmount === null ? null : {
      amountMinor: print.quoteAmount,
      text: moneyText(print.quoteAmount),
      note: print.quoteNote,
    },
    orderNumber: print.orderNumber,
    createdAt: print.createdAt,
  };
}

/** A print is bought on its own, from a cart holding only its quote. */
export async function payForPrint(
  db: Db,
  call: Call,
  print: PrintRequest,
): Promise<{ url: string; amount: number; currency: string; delivery: string; totals: Json }> {
  if (print.orderNumber) throw new BadRequestError('already_paid');
  if (print.status !== 'quoted' || !print.variantId || !print.customerEmail) throw new BadRequestError('not_quoted');

  let cart = print.cartId ? await getCart(db, print.cartId) : null;
  if (!cart || (cart.status !== 'open' && cart.status !== 'converting')) {
    cart = await createCart(db, { currency: 'NGN', customerId: print.customerId });
    await setPrintCart(db, print.id, cart.id);
    await addLine(db, { cartId: cart.id, variantId: print.variantId, qty: 1 });
  }
  if (cart.status === 'converting') await call('POST', '/shop/checkout/cancel', {}, cart.id);
  await call('POST', '/shop/checkout/start', undefined, cart.id);
  const { options } = await call('PUT', '/shop/checkout/addresses', { shipping: print.address }, cart.id);
  const cheapest = [...(options as ShippingQuote[])].sort((a, b) => a.amount.amount - b.amount.amount)[0];
  if (!cheapest) throw new BadRequestError('no_delivery_to_address');
  await call('PUT', '/shop/checkout/shipping', { optionId: cheapest.id }, cart.id);
  const payment = await openPayment(call, {
    cartId: cart.id,
    email: print.customerEmail,
    country: typeof print.address.countryCode === 'string' ? print.address.countryCode : null,
  });
  return { ...payment, delivery: cheapest.label };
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

export async function mailCustomerQuote(mailer: Mailer, print: PrintRequest, link: string): Promise<void> {
  if (!print.customerEmail || print.quoteAmount === null) return;
  const line =
    `${print.spec.name} will cost ${moneyText(print.quoteAmount)}, plus delivery.` +
    (print.quoteNote ? ` ${print.quoteNote}` : '');
  await send(mailer, print.customerEmail, `Your 3D print quote ${print.reference}`, line, 'Review and pay', printLink(link));
}
