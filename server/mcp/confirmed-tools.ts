import { createHash } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { PAYMENT_METHODS } from '../shop/orders/repo/manual';
import { OFFERED_PROVIDER_IDS } from '../shop/logistics/port';
import { isAdminRole } from '../../shared/roles';
import { DOUBT_WORDS, type Doubt } from '../../shared/marketing/affiliate-earn';
import type { AuthUser } from '../../shared/types';
import { AffiliateChange, differences, examplesFor, rulesInWords, withChange } from '../marketing/affiliates/change';
import { moneyText } from './internal';
import type { Call, Json } from './internal';
import { WRITE, tool } from './tool';

const Id = z.string().min(1).max(128);
const Email = z.string().trim().toLowerCase().min(3).max(320);
const Note = z.string().trim().min(1).max(500);
const Naira = z.number().min(0).max(100_000_000);
const Confirm = z.string().max(40).optional().describe('The code from the first call, only after the user says yes');
const HINTS = { ...WRITE, destructiveHint: true } as const;
const ASK = ' Call it once to see what will happen, show the user, then call it again with confirm.';

const kobo = (naira: number) => Math.round(naira * 100);
const seg = encodeURIComponent;
const some = (fields: Record<string, unknown>) => Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
const discountOn = (order: Json) => order.subtotal + order.shippingTotal + order.taxTotal + (order.addOnTotal ?? 0) - order.grandTotal;

/** Changes that pay out, book or rewrite something. Nothing happens until the exact change is confirmed. */
export function registerConfirmedTools(server: McpServer, a: { call: Call; user: AuthUser }): void {
  const { call, user } = a;

  const adminOnly = () => {
    if (!isAdminRole(user.role)) throw new Error('Only an admin can do this.');
  };
  const codeFor = (facts: unknown) => createHash('sha256').update(JSON.stringify([user.id, facts])).digest('hex').slice(0, 10);

  /* The code covers the current state too, so it stops working once the change is made or somebody else makes one. */
  async function confirmed(confirm: string | undefined, facts: unknown, willDo: unknown, act: () => Promise<unknown>) {
    const code = codeFor(facts);
    if (confirm === code) return act();
    return {
      willDo,
      confirm: code,
      note: confirm
        ? 'Not done: the details changed since that code was made. Show the user this and ask again.'
        : 'Nothing has happened yet. Show the user this. If they say yes, call again with the same input and this confirm code.',
    };
  }

  const orderByNumber = (number: string) => call('GET', `/shop/admin/orders/by-number/${seg(number)}`);

  tool(server, 'decide_application', {
    description: `Approve or decline someone who applied to a promotion such as the educator discount, remove or add back a member, or add someone who never applied. Approving, adding and declining email them. Read applications first and tell the user what the person wrote. The note is only for the team; decision note just saves one.${ASK}`,
    input: {
      promotionId: Id,
      email: Email,
      decision: z.enum(['approve', 'decline', 'remove', 'add_back', 'add', 'note']),
      note: z.string().trim().min(1).max(2000).optional(),
      confirm: Confirm,
    },
    hints: HINTS,
    run: async ({ promotionId, email, decision, note, confirm }) => {
      adminOnly();
      const base = `/marketing/promotions/${seg(promotionId)}`;
      const [{ promotion }, { grants }] = await Promise.all([call('GET', base), call('GET', `${base}/grants`)]);
      const grant = (grants as Json[]).find((g) => g.customerEmail === email);
      const about = { promotion: promotion.name, person: email, applicationNow: grant?.status ?? 'none', answers: grant?.evidence, note };
      if (decision === 'add') {
        if (grant) throw new Error(`They already have an application: ${grant.status}.`);
        return confirmed(confirm, ['add', promotionId, email, note], { ...about, does: 'Makes them a member and emails them.' }, () =>
          call('POST', `${base}/grants`, some({ email, note })),
        );
      }
      if (!grant) throw new Error('That person has not applied. Use add to make them a member anyway.');
      const path = `${base}/grants/${seg(email)}`;
      if (decision === 'note') {
        if (!note) throw new Error('Pass the note.');
        return call('POST', `${path}/note`, { note });
      }
      const allowed: Record<string, string[]> = { pending: ['approve', 'decline', 'remove'], approved: ['remove'], rejected: ['approve'], suspended: ['add_back'] };
      if (!allowed[grant.status]?.includes(decision)) throw new Error(`Their application is ${grant.status}, so that is not possible.`);
      if ((decision === 'decline' || decision === 'remove') && !note) throw new Error('Ask the user why, and pass it as the note. Only the team sees it.');
      const does = {
        approve: 'They get the promotion and an email saying so.',
        decline: 'They do not get it. They get a polite email without the note.',
        remove: 'They stop getting it and cannot apply again until added back. No email.',
        add_back: 'They get it again and an email saying so.',
      }[decision];
      return confirmed(confirm, [decision, promotionId, email, grant.revision, note], { ...about, does }, () =>
        call('POST', `${path}/decision`, {
          decision: { approve: 'approve', decline: 'reject', remove: 'revoke', add_back: 'reinstate' }[decision],
          expectedRevision: grant.revision,
          ...some({ note }),
        }),
      );
    },
  });

  tool(server, 'finish_spool_return', {
    description: `Finish a spool pickup. inspect records how many spools were good and pays the customer their points; reject refuses them all; cancel stops the pickup; costs records what it cost the shop, in naira.${ASK}`,
    input: {
      returnId: Id,
      step: z.enum(['inspect', 'reject', 'cancel', 'costs']),
      accepted: z.number().int().min(0).max(100_000).optional().describe('For inspect'),
      turnedAway: z.number().int().min(0).max(100_000).optional().describe('For inspect: how many were not good'),
      reason: Note.optional().describe('Needed when any are turned away'),
      bonusPoints: z.number().int().min(1).max(1_000_000).optional(),
      transportNaira: Naira.optional(),
      localNaira: Naira.optional(),
      driverNaira: Naira.optional(),
      feesNaira: Naira.optional(),
      confirm: Confirm,
    },
    hints: HINTS,
    run: async ({ returnId, step, accepted, turnedAway = 0, reason, bonusPoints, confirm, ...costs }) => {
      adminOnly();
      const path = `/marketing/returns/${seg(returnId)}`;
      const { request } = await call('GET', path);
      if (step !== 'costs' && !request.allowedActions.includes(step)) {
        throw new Error(`That pickup is ${request.status}. What it allows now: ${request.allowedActions.join(', ') || 'nothing'}.`);
      }
      const about = { customer: request.customerEmail, status: request.status, theySaid: request.qtyDeclared };
      const body: Json = { expectedRevision: request.revision };
      let does: Json;
      if (step === 'inspect') {
        if (!request.serviceAreaId) throw new Error('This pickup has no collection area, so it cannot pay points. Reject it, then record it again with add_spool_return and an areaId.');
        if (accepted === undefined) throw new Error('Pass how many were accepted.');
        if (turnedAway > 0 && !reason) throw new Error('Pass the reason some were turned away.');
        Object.assign(body, { qtyAccepted: accepted, qtyRejected: turnedAway }, some({ rejectedReason: turnedAway > 0 ? reason : undefined, bonusPoints }));
        does = { accepted, turnedAway, reason, pointsPaid: accepted * request.pointsPerUnitSnapshot, bonusPoints };
      } else if (step === 'costs') {
        const { transportNaira, localNaira, driverNaira, feesNaira } = costs;
        const given = Object.entries({ transportMinor: transportNaira, localMinor: localNaira, driverMinor: driverNaira, feesMinor: feesNaira }).filter(([, v]) => v !== undefined);
        if (given.length === 0) throw new Error('Pass at least one cost.');
        for (const [key, naira] of given) body[key] = kobo(naira!);
        if (reason) body.note = reason;
        does = { recordsCosts: some(costs), note: reason };
      } else {
        if (reason) body.reason = reason;
        does = step === 'reject' ? 'Refuses the spools. The customer gets no points.' : 'Stops the pickup.';
      }
      return confirmed(confirm, [step, returnId, body], { ...about, does }, () => call('POST', `${path}/${step}`, body));
    },
  });

  tool(server, 'give_points', {
    description: `Give a customer points, or take some away with a minus number. They get an email when points are added.${ASK}`,
    input: { email: Email, points: z.number().int().min(-1_000_000).max(1_000_000), reason: Note.optional(), confirm: Confirm },
    hints: HINTS,
    run: async ({ email, points, reason, confirm }) => {
      adminOnly();
      if (points === 0) throw new Error('Pass how many points.');
      const base = `/marketing/customers/${seg(email)}`;
      const [customer, { items }] = await Promise.all([call('GET', base), call('GET', `${base}/ledger?limit=1`)]);
      return confirmed(
        confirm,
        ['points', email, points, reason, items[0]?.id ?? null],
        { customer: email, points, reason, now: customer },
        () => call('POST', '/marketing/adjustments', { email, delta: points, ...some({ reason }) }),
      );
    },
  });

  tool(server, 'courier', {
    description:
      'Book a courier for a parcel that is already packed. parcelId comes from the fulfillments of read_store order. prices lists what each courier charges, each with its own confirm code: show them and let the user pick. book needs optionId, quoteRef and confirm from that option, and the shop is charged. refresh checks where it is. cancel stops a booking. Prices come from the courier the customer picked unless you name another. by_hand needs orderId instead, and keeps automatic booking away from that order.',
    input: {
      parcelId: Id.optional(),
      orderId: Id.optional(),
      step: z.enum(['prices', 'book', 'refresh', 'cancel', 'by_hand']),
      courier: z.enum(OFFERED_PROVIDER_IDS).optional(),
      optionId: z.string().min(1).max(200).optional(),
      quoteRef: z.string().max(200).optional(),
      city: z.string().max(120).optional().describe('Only if the courier does not know the city on the order'),
      reason: z.string().max(255).optional().describe('For cancel'),
      confirm: Confirm,
    },
    hints: HINTS,
    run: async ({ parcelId, orderId, step, courier, optionId, quoteRef, city, reason, confirm }) => {
      adminOnly();
      if (step === 'by_hand') {
        if (!orderId) throw new Error('Say which order: pass its orderId.');
        await call('POST', `/shop/admin/orders/${seg(orderId)}/ship-by-hand`, {});
        return { done: true, note: 'This order will not be booked automatically. Somebody has to ship it.' };
      }
      if (!parcelId) throw new Error('Say which parcel: pass its parcelId.');
      const path = `/shop/admin/fulfillments/${seg(parcelId)}/courier`;
      const facts = (option: string | undefined, ref: string | undefined) => ['courier', parcelId, option, ref ?? null, city ?? null, courier ?? null];
      if (step === 'refresh') return call('POST', `${path}/refresh`, {});
      if (step === 'cancel') {
        return confirmed(confirm, ['courier-cancel', parcelId, reason], { does: 'Cancels the courier for this parcel. The courier may still charge for it.', reason }, () =>
          call('POST', `${path}/cancel`, some({ reason })),
        );
      }
      if (step === 'prices') {
        const { options, quoteRef: ref, ...quote } = await call('POST', `${path}/quote`, some({ routingCity: city, provider: courier }));
        return {
          ...quote,
          ...some({ quoteRef: ref ?? undefined }),
          options: (options as Json[]).map((o) => ({
            optionId: o.id,
            courier: o.carrier,
            service: o.label,
            price: moneyText(o.amountMinor, o.currency),
            ...some({ arrives: o.eta, pickup: o.pickupEta }),
            confirm: codeFor(facts(o.id, ref ?? undefined)),
          })),
          note: 'Nothing is booked. Show the prices and book only the one the user picks.',
        };
      }
      if (!optionId || confirm !== codeFor(facts(optionId, quoteRef))) {
        throw new Error('Not booked. Use prices first, then pass the optionId, quoteRef, city and confirm of the one the user picked.');
      }
      return call('POST', `${path}/book`, { optionId, quoteRef: quoteRef ?? null, ...some({ routingCity: city, provider: courier }) });
    },
  });

  tool(server, 'change_order_item', {
    description: `Swap an item on a paid online order that is not packed yet, for example black instead of clear. What the customer paid stays the same and stock is corrected. With emailCustomer they get an email showing the change, with your message in it. Photos can only be added on the order screen.${ASK}`,
    input: {
      orderNumber: Id,
      item: z.string().min(1).max(300).describe('Its name on the order, or its line id'),
      quantity: z.number().int().min(1).max(10_000).describe('How many of them to swap'),
      newProductId: Id,
      newVariantId: Id,
      emailCustomer: z.boolean(),
      message: Note.optional().describe('For the customer'),
      confirm: Confirm,
    },
    hints: HINTS,
    run: async ({ orderNumber, item, quantity, newProductId, newVariantId, emailCustomer, message, confirm }) => {
      adminOnly();
      const [{ order, lines }, { product }] = await Promise.all([
        orderByNumber(orderNumber),
        call('GET', `/shop/admin/products/${seg(newProductId)}`),
      ]);
      if (order.source === 'manual') throw new Error('This sale was recorded by hand. Use change_manual_sale.');
      const variant = (product.variants as Json[]).find((v) => v.id === newVariantId);
      if (!variant) throw new Error('That version is not on that product.');
      const named = (title: string, options: Record<string, string> | null) => [title, ...Object.values(options ?? {}).filter(Boolean)].join(' · ');
      const all = (lines as Json[]).map((l) => ({ ...l, name: named(l.title, l.optionValues) }));
      const wanted = item.toLowerCase();
      const found = all.filter((l) => l.id === item || l.name.toLowerCase().includes(wanted));
      if (found.length !== 1) throw new Error(`Pick one item: ${all.map((l) => `${l.name} (${l.id})`).join('; ')}.`);
      const line = found[0]!;
      const open = line.qty - line.fulfilledQty;
      if (quantity > open) throw new Error(open > 0 ? `Only ${open} of those are not packed yet.` : 'Those are already packed.');
      return confirmed(
        confirm,
        ['swap', order.id, order.revision, line.id, newVariantId, quantity, emailCustomer, message],
        {
          order: order.orderNumber,
          customer: order.email,
          from: `${quantity} × ${line.name}`,
          to: `${quantity} × ${named(product.title, variant.optionValues)}`,
          newItemInStock: variant.available,
          price: 'What they paid does not change.',
          email: emailCustomer ? `Goes to ${order.email}` : 'No email',
          message,
        },
        async () => {
          const after = await call('POST', `/shop/admin/orders/${order.id}/lines/${seg(line.id)}/change`, {
            variantId: newVariantId,
            qty: quantity,
            baseRevision: order.revision,
            notify: emailCustomer,
            ...some({ note: message }),
          });
          return { order: after.order.orderNumber, items: (after.lines as Json[]).map((l) => `${l.qty} × ${named(l.title, l.optionValues)}`) };
        },
      );
    },
  });

  tool(server, 'change_manual_sale', {
    description: `Edit or void a sale the team recorded by hand. Only the fields you pass change; items replaces the whole list. Voiding takes it out of the sales figures and returns the stock. Online orders cannot be changed here.${ASK}`,
    input: {
      orderNumber: Id,
      change: z.enum(['edit', 'void']),
      reason: Note.optional().describe('For void'),
      soldOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      items: z.array(z.object({ variantId: Id, quantity: z.number().int().min(1).max(100_000), eachNaira: Naira })).min(1).max(100).optional(),
      paidBy: z.enum(PAYMENT_METHODS).optional(),
      paymentReference: z.string().max(200).optional(),
      customerName: z.string().max(200).optional(),
      customerEmail: z.string().max(320).optional(),
      customerPhone: z.string().max(50).optional(),
      deliveryNaira: Naira.optional(),
      discountNaira: Naira.optional(),
      taxNaira: Naira.optional(),
      note: z.string().max(2000).optional(),
      confirm: Confirm,
    },
    hints: HINTS,
    run: async (t) => {
      adminOnly();
      const { order, lines, manual } = await orderByNumber(t.orderNumber);
      if (order.source !== 'manual') throw new Error('That is an online order. Use change_order_item, or guide_money_action to refund or cancel it.');
      if (order.status === 'cancelled') throw new Error('That sale is already voided.');
      const about = { sale: order.orderNumber, totalNow: moneyText(order.grandTotal, order.currency) };
      if (t.change === 'void') {
        return confirmed(t.confirm, ['void', order.id, order.revision, t.reason], { ...about, does: 'Voids it: out of the sales figures, stock goes back. It cannot be undone.', reason: t.reason }, async () => {
          const after = await call('POST', `/shop/admin/orders/${order.id}/void`, { baseRevision: order.revision, ...some({ reason: t.reason }) });
          return { sale: after.order.orderNumber, status: after.order.status, stock: after.stock };
        });
      }
      const at = order.shippingAddress ?? {};
      const address = some({ line1: at.line1 || undefined, city: at.city || undefined, region: at.region || at.state || undefined });
      const before = {
        soldAt: new Date((order.paidAt ?? order.placedAt) + 3_600_000).toISOString().slice(0, 10),
        lines: (lines as Json[]).map((l) => ({ variantId: l.variantId, qty: l.qty, unitAmount: l.unitAmount })),
        paymentMethod: manual.paymentMethod,
        ...some({ paymentReference: manual.paymentReference ?? undefined }),
        takeFromStock: manual.stockTaken,
        advanced: {
          customer: some({ name: manual.customer.name ?? undefined, email: manual.customer.email ?? undefined, phone: manual.customer.phone ?? undefined }),
          ...some({ salesChannel: manual.salesChannel ?? undefined, note: manual.note ?? undefined }),
          ...(Object.keys(address).length ? { address: { ...address, countryCode: at.countryCode || at.country || 'NG' } } : {}),
          shippingAmount: order.shippingTotal,
          discountAmount: Math.max(0, discountOn(order)),
          taxAmount: order.taxTotal,
        },
      };
      const money = (naira: number | undefined) => (naira === undefined ? undefined : kobo(naira));
      const body = {
        ...before,
        ...some({
          soldAt: t.soldOn,
          lines: t.items?.map((i) => ({ variantId: i.variantId, qty: i.quantity, unitAmount: kobo(i.eachNaira) })),
          paymentMethod: t.paidBy,
          paymentReference: t.paymentReference,
        }),
        advanced: {
          ...before.advanced,
          customer: { ...before.advanced.customer, ...some({ name: t.customerName, email: t.customerEmail, phone: t.customerPhone }) },
          ...some({ shippingAmount: money(t.deliveryNaira), discountAmount: money(t.discountNaira), taxAmount: money(t.taxNaira), note: t.note }),
        },
      };
      const { orderNumber: _number, change: _change, confirm: _confirm, reason: _reason, ...changes } = t;
      if (Object.keys(some(changes)).length === 0) throw new Error('Pass what to change.');
      const adv = body.advanced as Json;
      const total =
        (body.lines as { qty: number; unitAmount: number }[]).reduce((sum, l) => sum + l.qty * l.unitAmount, 0) + adv.shippingAmount + adv.taxAmount - adv.discountAmount;
      return confirmed(
        t.confirm,
        ['edit', order.id, order.revision, body],
        { ...about, totalAfter: moneyText(total, order.currency), changes: some(changes) },
        async () => {
          const after = await call('PUT', `/shop/admin/orders/${order.id}/manual`, { ...body, baseRevision: order.revision });
          return { sale: after.order.orderNumber, total: moneyText(after.order.grandTotal, after.order.currency), stock: after.stock };
        },
      );
    },
  });

  tool(server, 'set_bulk_discount', {
    description: `Set the buy-more-pay-less steps for the whole shop, for example 5 or more gets 10% off. This replaces every step; an empty list turns it off. A product with its own steps keeps them. Read bulk_discount first.${ASK}`,
    input: {
      steps: z.array(z.object({ from: z.number().int().min(2).max(100_000).describe('Quantity'), percentOff: z.number().min(0.01).max(50) })).max(12),
      confirm: Confirm,
    },
    hints: HINTS,
    run: async ({ steps, confirm }) => {
      adminOnly();
      const { tiers } = await call('GET', '/shop/admin/bulk-tiers');
      const next = steps.map((s) => ({ minQty: s.from, percentBps: Math.round(s.percentOff * 100) }));
      const words = (list: Json[]) => list.map((x) => `${x.minQty} or more: ${x.percentBps / 100}% off`);
      return confirmed(confirm, ['bulk', tiers, next], { now: words(tiers), after: words(next), does: 'Customers see it straight away.' }, () =>
        call('PUT', '/shop/admin/bulk-tiers', { tiers: next }),
      );
    },
  });

  tool(server, 'change_affiliate_rules', {
    description: `Change how the affiliate programme works: on or off, points for each order or for money spent (step, smallest order, most points), what a point is worth, the payout minimum, the discount for people who buy through a link, and the discount on affiliates' own orders. Pass every change the user asked for in one call; anything left out stays. The answer lists each change and works out real orders with it, so show both.${ASK}`,
    input: { ...AffiliateChange.shape, confirm: Confirm },
    hints: HINTS,
    run: async ({ confirm, ...change }) => {
      adminOnly();
      const { settings: now } = await call('GET', '/marketing/affiliates');
      const next = withChange(now, change);
      const changes = differences(now, next);
      if (changes.length === 0) return { nothingToChange: true, rules: rulesInWords(now) };
      const { revision, ...body } = next;
      const does = next.open ? 'New orders use it straight away, and the shop pages explain the new rules.' : 'The programme is off, so customers do not see it until it is turned on.';
      return confirmed(confirm, ['affiliate-rules', revision, body], { changes, examples: examplesFor(next), does }, async () => {
        const { settings } = await call('PUT', '/marketing/affiliates/settings', { ...body, expectedRevision: revision });
        return { saved: true, rules: rulesInWords(settings) };
      });
    },
  });

  tool(server, 'decide_affiliate_sale', {
    description: `Settle a sale that is held because it may be the same person again. counted gives the affiliate the points, refused does not. It cannot be undone, and the buyer is not affected either way. Get saleId from checks in read_store affiliates and tell the user why it is held.${ASK}`,
    input: { saleId: Id, decision: z.enum(['counted', 'refused']), confirm: Confirm },
    hints: HINTS,
    run: async ({ saleId, decision, confirm }) => {
      adminOnly();
      const sale = ((await call('GET', '/marketing/affiliates')).checks as Json[]).find((s) => s.id === saleId);
      if (!sale) throw new Error('That sale is not waiting for a decision.');
      const about = { order: sale.orderNumber, affiliate: sale.affiliate, buyer: sale.buyer, points: sale.points, whyHeld: DOUBT_WORDS[sale.reason as Doubt] };
      return confirmed(confirm, ['affiliate-sale', saleId, decision], { ...about, does: decision === 'counted' ? 'The affiliate gets the points.' : 'The affiliate gets no points for it.' }, () =>
        call('POST', `/marketing/affiliates/sales/${seg(saleId)}/decision`, { decision }),
      );
    },
  });

  tool(server, 'change_blog_category', {
    description: `Rename or delete a blog category. Get categoryId from read_store blog_categories. Posts follow the new name. When deleting, moveTo names the category its posts go to; without it they have none.${ASK}`,
    input: {
      categoryId: Id,
      change: z.enum(['rename', 'delete']),
      newName: z.string().trim().min(1).max(100).optional(),
      moveTo: z.string().trim().min(1).max(100).optional(),
      confirm: Confirm,
    },
    hints: HINTS,
    run: async ({ categoryId, change, newName, moveTo, confirm }) => {
      adminOnly();
      const { categories } = await call('GET', '/categories');
      const category = (categories as Json[]).find((x) => x.id === categoryId);
      if (!category) throw new Error('No blog category has that id.');
      if (change === 'rename' && !newName) throw new Error('Pass newName.');
      return confirmed(confirm, [change, category, newName, moveTo], { category, change, newName, postsMoveTo: change === 'delete' ? (moveTo ?? 'no category') : undefined }, () =>
        change === 'rename'
          ? call('PATCH', `/categories/${seg(categoryId)}`, { name: newName })
          : call('DELETE', `/categories/${seg(categoryId)}?reassign=${seg(moveTo ?? '-')}`),
      );
    },
  });
}
