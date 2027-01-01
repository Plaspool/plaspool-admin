import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { Db } from '../db/client';
import type { Customer } from '../shop/cart/identity/customers';
import { productsToReview } from '../shop/reviews/eligibility';
import { CallError, moneyText } from './internal';
import type { Call, Json } from './internal';
import { READ, WRITE, tool } from './tool';

const day = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

const APPLICATION: Record<string, string> = {
  pending: 'waiting for the shop to decide',
  approved: 'approved',
  rejected: 'declined',
  suspended: 'removed',
};

/** What a customer does after buying: points, spool pickups, programmes and reviews. */
export function registerAccountTools(server: McpServer, a: { db: Db; call: Call; customer: Customer }): void {
  const { db, call, customer } = a;

  tool(server, 'see_points', {
    description: "The customer's points: how many they have, and how they earned or spent them, newest first.",
    input: { cursor: z.string().max(500).optional() },
    hints: READ,
    run: async ({ cursor }) => {
      const [points, history] = await Promise.all([
        call('GET', '/marketing/me/points'),
        call('GET', `/marketing/me/points/ledger?limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`),
      ]);
      return { ...points, history };
    },
  });

  tool(server, 'see_spool_returns', {
    description:
      'Empty spools can be sent back for points. Shows what each one earns, the fewest we collect, and the pickups this customer already asked for. Pass state to list the areas we collect from there, with the areaId that request_spool_pickup needs.',
    input: { state: z.string().min(2).max(64).optional().describe('For example Lagos') },
    hints: READ,
    run: async ({ state }) => {
      const [{ program }, { items }, { areas }] = await Promise.all([
        call('GET', '/public/marketing/rewards'),
        call('GET', '/marketing/me/returns'),
        call('GET', '/public/marketing/areas'),
      ]);
      const wanted = state?.trim().toLowerCase().replace(/ state$/, '');
      return {
        program,
        pickups: (items as Json[]).map((r) => ({
          id: r.id,
          status: r.status,
          sent: r.qtyDeclared,
          accepted: r.qtyAccepted,
          pointsEarned: r.pointsAwarded,
          pickupAt: day(r.pickupScheduledAt),
          driver: r.driverName,
          askedAt: day(r.createdAt),
        })),
        states: [...new Set((areas as Json[]).map((x) => x.region))],
        ...(wanted
          ? {
              areas: (areas as Json[])
                .filter((x) => x.region.toLowerCase() === wanted)
                .map((x) => ({ areaId: x.id, name: x.name })),
            }
          : {}),
      };
    },
  });

  tool(server, 'request_spool_pickup', {
    description:
      'Ask the shop to collect empty spools. Get the minimum and the areaId from see_spool_returns, and ask the customer how many they have, their phone and the address. One open pickup at a time. The shop then sets the day.',
    input: {
      quantity: z.number().int().min(1).max(100_000),
      areaId: z.string().min(1).max(200),
      address: z.string().min(1).max(1000),
      phone: z.string().min(7).max(40),
      name: z.string().max(200).optional(),
    },
    hints: { ...WRITE, destructiveHint: true },
    run: async ({ quantity, areaId, address, phone, name }) => {
      const made = await call('POST', '/marketing/me/returns', {
        qtyDeclared: quantity,
        serviceAreaId: areaId,
        pickupAddress: address,
        phone,
        ...(name ? { name } : {}),
      });
      return { ...made, next: 'The shop checks it and sets a pickup day. Points come after the spools are counted.' };
    },
  });

  tool(server, 'see_programmes', {
    description:
      'Programmes the customer can join, such as the educator discount, with the questions each one asks and where any application of theirs stands.',
    input: {},
    hints: READ,
    run: async () => {
      const { promotions, grants } = await call('GET', '/marketing/me/promotions');
      return {
        programmes: (promotions as Json[]).map((p) => ({
          key: p.key,
          name: p.name,
          description: p.description,
          ends: day(p.endsAt),
          questions: p.evidenceFields,
          yourApplication: p.grant ? APPLICATION[p.grant.status] : null,
        })),
        yours: (grants as Json[]).map((g) => ({ name: g.name, status: APPLICATION[g.status], decidedAt: day(g.decidedAt) })),
      };
    },
  });

  tool(server, 'apply_to_programme', {
    description:
      "Join or apply to a programme from see_programmes; one with no questions may let them in at once, so get their yes first. Ask the customer each question and send their own answers, keyed by the question's key. A question of kind link needs a full web address. Never make one up.",
    input: {
      key: z.string().min(1).max(120),
      answers: z.record(z.string().min(1).max(40), z.string().max(2000)).optional(),
    },
    hints: { ...WRITE, destructiveHint: true },
    run: async ({ key, answers }) => {
      const { grant } = await call('POST', `/marketing/me/promotions/${encodeURIComponent(key)}/apply`, {
        ...(answers ? { evidence: answers } : {}),
      });
      return {
        status: APPLICATION[grant.status],
        next:
          grant.status === 'approved'
            ? 'They are in. see_programmes says what they get.'
            : 'The shop reads it and decides. Check back with see_programmes.',
      };
    },
  });

  tool(server, 'things_to_review', {
    description: 'What this customer bought and has not reviewed yet.',
    input: {},
    hints: READ,
    run: async () => ({ products: await productsToReview(db, customer) }),
  });

  tool(server, 'write_review', {
    description:
      'Send a review of something the customer bought. The rating and the opinion must come from them; you may tidy the wording, but read it back before sending. The shop checks it before it shows. Photos are added on the website.',
    input: {
      productSlug: z.string().regex(/^[a-z0-9-]+$/).max(120).describe('slug from things_to_review'),
      rating: z.number().int().min(1).max(5),
      review: z.string().trim().min(10).max(5000),
      title: z.string().max(200).optional(),
      name: z.string().max(120).optional().describe('The name to show, when the account has none'),
    },
    hints: { ...WRITE, destructiveHint: true },
    run: async ({ productSlug, rating, review, title, name }) => {
      const sent = await call('POST', '/shop/reviews/submit', {
        productSlug,
        rating,
        body: review,
        ...(title ? { title } : {}),
        ...(name ? { authorName: name } : {}),
      });
      return { reviewId: sent.reviewId, status: sent.status, next: 'It shows in the shop once it is approved.' };
    },
  });

  tool(server, 'how_you_found_us', {
    description:
      'The one question the shop asks buyers: where they heard about us. Call it without an answer to get the question and choices. survey is null when there is nothing to ask. Only send what the customer picked.',
    input: { answer: z.string().max(40).optional(), detail: z.string().max(120).optional().describe('Only with Something else') },
    hints: { ...WRITE, idempotentHint: true },
    run: async ({ answer, detail }) => {
      const { survey } = await call('GET', '/shop/survey');
      if (!answer) return { survey };
      if (!survey) throw new Error('There is nothing to answer: they have answered already, or have not bought yet.');
      return call('POST', '/shop/survey', { answer, ...(detail ? { detail } : {}) });
    },
  });

  tool(server, 'see_affiliate', {
    description:
      "The affiliate programme: the customer's own link, points, history and payouts if they are in it, or how it works if they are not. To join, use apply_to_programme with affiliate. A payout to a bank account is asked for on plaspool.com/affiliates, so never ask for bank details.",
    input: {},
    hints: READ,
    run: async () => {
      const how = await call('GET', '/public/marketing/affiliates');
      const member = await call('GET', '/marketing/me/affiliate').catch((cause: unknown) => {
        if (cause instanceof CallError && cause.status === 404) return null;
        throw cause;
      });
      return member ? { member: true, ...member } : { member: false, how };
    },
  });

  tool(server, 'swap_affiliate_points', {
    description:
      'Turn affiliate points into a code for money off filament. Read see_affiliate first, tell the customer how much the points are worth, and only call this after they say yes. The points are spent straight away. The code works once, at checkout.',
    input: { points: z.number().int().min(1).max(10_000_000) },
    hints: { ...WRITE, destructiveHint: true },
    run: async ({ points }) => {
      const { voucher } = await call('POST', '/marketing/me/affiliate/voucher', { points });
      return { code: voucher.code, worth: moneyText(voucher.amountMinor) };
    },
  });
}
