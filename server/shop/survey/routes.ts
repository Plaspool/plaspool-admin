import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import { currentDb } from '../../app-env';
import type { AppEnv } from '../../app-env';
import { readJson, readQuery, str } from '../../middleware/errors';
import { clientIp, limit } from '../../middleware/ratelimit';
import { BadRequestError } from '../../repo/errors';
import { shopCors, shopPreflight } from '../cart/cors';
import { resolveShopCustomer } from '../cart/identity/customers';
import type { ShopEnv } from '../cart/shop-env';
import { SOMETHING_ELSE, emailForBuyer, emailForPayment, getSurveySettings, hasAnswered, saveAnswer } from './repo';

/** The shop's side: is there a question for this buyer, and their one answer. */
export function createSurveyRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = '/shop/survey';
  routes.use(path, shopCors<AppEnv>());
  routes.options(path, (c) => shopPreflight(c as unknown as Context<ShopEnv>));
  routes.use(path, async (c, next) => {
    await limit(c, `survey:${clientIp(c)}`, 60, 60_000);
    await next();
  });

  const open = async (c: Context<AppEnv>, payment: string | undefined) => {
    const db = currentDb(c);
    const settings = await getSurveySettings(db);
    if (!settings.enabled) return null;
    const customer = payment ? null : await resolveShopCustomer(c);
    const email = payment
      ? await emailForPayment(db, payment)
      : customer && (await emailForBuyer(db, customer));
    return !email || (await hasAnswered(db, email)) ? null : { email, settings };
  };

  routes.get(path, async (c) => {
    const { payment } = readQuery(c, z.object({ payment: str().max(80).optional() }).strict());
    const found = await open(c, payment);
    c.header('cache-control', 'no-store');
    return c.json({ survey: found && { question: found.settings.question, options: found.settings.options } });
  });

  routes.post(path, async (c) => {
    const body = await readJson(
      c,
      z
        .object({
          payment: str().max(80).optional(),
          answer: str().trim().min(1).max(40),
          detail: str().trim().max(120).optional(),
        })
        .strict(),
    );
    const found = await open(c, body.payment);
    if (found) {
      const other = body.answer === SOMETHING_ELSE;
      if (!other && !found.settings.options.includes(body.answer)) throw new BadRequestError('answer');
      await saveAnswer(currentDb(c), found.email, body.answer, other ? body.detail || null : null);
    }
    return c.json({ ok: true });
  });
  return routes;
}
