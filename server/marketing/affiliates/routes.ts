import { Hono } from 'hono';
import { z } from 'zod';
import { currentDb, currentUser } from '../../app-env';
import { UnauthenticatedError, pathParam, readJson, str } from '../../middleware/errors';
import { clientIp, limit } from '../../middleware/ratelimit';
import { requireAdmin, requireAuth } from '../../middleware/session';
import { NotFoundError } from '../../repo/errors';
import { execCtx } from '../../shop/prints/routes';
import { storefrontOrigin } from '../../shop/storefront-url';
import { foldEmail } from '../ledger/repo';
import { DeviceBody, readDevice, rememberAffiliateDevice } from './referral';
import { mailPayoutAsked, mailPayoutDecided } from './mail';
import {
  adjustPoints,
  affiliateApplication,
  affiliateHistory,
  decidePayout,
  decideSale,
  ensureAffiliate,
  getAffiliateSettings,
  shownSettings,
  isAffiliate,
  listAffiliates,
  makeVoucher,
  requestPayout,
  saveAffiliateSettings,
} from './repo';
import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../../app-env';

const Points = z.number().int().min(1).max(10_000_000);

const SettingsBody = z
  .object({
    expectedRevision: z.number().int().min(1),
    open: z.boolean(),
    pointsPerOrder: z.number().int().min(0).max(1_000_000),
    pointValueMinor: z.number().int().min(1).max(10_000_000),
    minOrderMinor: z.number().int().min(0).max(2_000_000_000),
    minPayoutPoints: Points,
    ownDiscount: z.boolean(),
    minItems: z.number().int().min(1).max(1000),
    tiers: z
      .array(z.object({ fromMinor: z.number().int().min(0).max(2_000_000_000), percentBps: z.number().int().min(1).max(9000) }).strict())
      .max(6),
    earnBy: z.enum(['order', 'spend']),
    stepMinor: z.number().int().min(100).max(2_000_000_000),
    pointsPerStep: z.number().int().min(1).max(1_000_000),
    maxPoints: z.number().int().min(1).max(1_000_000).nullable(),
    friendPercentBps: z.number().int().min(0).max(9000),
    friendMinOrderMinor: z.number().int().min(0).max(2_000_000_000),
    friendMaxOffMinor: z.number().int().min(1).max(2_000_000_000).nullable(),
  })
  .strict();

export function createAffiliateRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/affiliates', requireAuth(), async (c) => {
    const db = currentDb(c);
    const [settings, rest] = await Promise.all([getAffiliateSettings(db), listAffiliates(db)]);
    return c.json({ settings, ...rest });
  });

  routes.put('/affiliates/settings', requireAdmin(), async (c) => {
    const { expectedRevision, ...next } = await readJson(c, SettingsBody);
    return c.json({ settings: await saveAffiliateSettings(currentDb(c), next, { expectedRevision, now: Date.now() }) });
  });

  routes.get('/affiliates/people/:email', requireAuth(), async (c) => {
    const db = currentDb(c);
    const email = foldEmail(pathParam(c, 'email'));
    if (!(await isAffiliate(db, email))) throw new NotFoundError(email);
    const affiliate = await ensureAffiliate(db, email, Date.now());
    const [history, application] = await Promise.all([affiliateHistory(db, email), affiliateApplication(db, email)]);
    return c.json({ affiliate, link: shareLink(affiliate.code), application, ...history });
  });

  routes.post('/affiliates/people/:email/points', requireAdmin(), async (c) => {
    const body = await readJson(
      c,
      z
        .object({
          points: z.number().int().min(-1_000_000).max(1_000_000).refine((n) => n !== 0),
          note: str().trim().min(1).max(300),
        })
        .strict(),
    );
    return c.json({ affiliate: await adjustPoints(currentDb(c), { email: foldEmail(pathParam(c, 'email')), ...body, now: Date.now() }) });
  });

  routes.post('/affiliates/sales/:id/decision', requireAdmin(), async (c) => {
    const { decision } = await readJson(c, z.object({ decision: z.enum(['counted', 'refused']) }).strict());
    await decideSale(currentDb(c), { id: pathParam(c, 'id'), decision, actorId: currentUser(c).id, now: Date.now() });
    return c.json({ ok: true });
  });

  routes.post('/affiliates/payouts/:id/decision', requireAdmin(), async (c) => {
    const body = await readJson(
      c,
      z.object({ decision: z.enum(['paid', 'declined']), note: str().trim().max(500).optional() }).strict(),
    );
    const payout = await decidePayout(currentDb(c), {
      id: pathParam(c, 'id'),
      decision: body.decision,
      note: body.note || null,
      actorId: currentUser(c).id,
      now: Date.now(),
    });
    const mail = mailPayoutDecided(payout);
    execCtx(c)?.waitUntil(mail);
    return c.json({ payout });
  });

  return routes;
}

const shareLink = (code: string) => `${storefrontOrigin()}/?ref=${code}`;

export function createCustomerAffiliateRoutes(deps: {
  customer?: (c: Context<AppEnv>) => Promise<{ id: string; email: string | null } | null>;
  cors?: MiddlewareHandler<AppEnv>;
}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  if (deps.cors) {
    routes.use('/me/affiliate', deps.cors);
    routes.use('/me/affiliate/*', deps.cors);
  }

  async function member(c: Context<AppEnv>): Promise<string> {
    const customer = await deps.customer?.(c);
    if (!customer?.email) throw new UnauthenticatedError();
    const email = foldEmail(customer.email);
    if (!(await isAffiliate(currentDb(c), email))) throw new NotFoundError('affiliate');
    return email;
  }

  routes.get('/me/affiliate', async (c) => {
    const db = currentDb(c);
    const email = await member(c);
    const [settings, affiliate, history] = await Promise.all([
      getAffiliateSettings(db),
      ensureAffiliate(db, email, Date.now()),
      affiliateHistory(db, email),
    ]);
    c.header('cache-control', 'private, no-store');
    return c.json({
      settings: shownSettings(settings),
      affiliate,
      link: shareLink(affiliate.code),
      entries: history.entries.map(({ review: _, ...entry }) => entry),
      payouts: history.payouts.map((x) => ({ ...x, accountNumber: x.accountNumber.slice(-4) })),
    });
  });

  routes.post('/me/affiliate/device', async (c) => {
    const email = await member(c);
    await limit(c, `affiliate-device:${email}`, 30, 60 * 60_000);
    const device = readDevice(await readJson(c, DeviceBody), c.req.header('cf-connecting-ip') ?? clientIp(c));
    await rememberAffiliateDevice(currentDb(c), email, device, Date.now());
    return c.json({ ok: true });
  });

  routes.post('/me/affiliate/voucher', async (c) => {
    const email = await member(c);
    const { points } = await readJson(c, z.object({ points: Points }).strict());
    return c.json({ voucher: await makeVoucher(currentDb(c), { email, points, now: Date.now() }) }, 201);
  });

  routes.post('/me/affiliate/payout', async (c) => {
    const email = await member(c);
    const body = await readJson(
      c,
      z
        .object({
          points: Points,
          bankName: str().trim().min(2).max(80),
          accountNumber: str().trim().regex(/^\d{10}$/, 'accountNumber'),
          accountName: str().trim().min(2).max(120),
        })
        .strict(),
    );
    const db = currentDb(c);
    const payout = await requestPayout(db, { email, ...body, now: Date.now() });
    const mail = mailPayoutAsked(db, payout);
    execCtx(c)?.waitUntil(mail);
    return c.json({ payout: { ...payout, accountNumber: payout.accountNumber.slice(-4) } }, 201);
  });

  return routes;
}
