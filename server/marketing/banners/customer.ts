import { Hono } from 'hono';
import { z } from 'zod';
import type { Context, MiddlewareHandler } from 'hono';
import { pathParam, readJson, readQuery } from '../../middleware/errors';
import { currentDb } from '../../app-env';
import { viewerOf } from '../audiences/membership';
import { listBannersForViewer, recordBannerView } from './repo';
import type { AppEnv } from '../../app-env';

export type BannerCustomerResolver = (
  c: Context<AppEnv>,
) => Promise<{ id: string; email: string | null } | null>;

export const NO_BANNER_CUSTOMER: BannerCustomerResolver = () => Promise.resolve(null);

export interface CustomerBannerDeps {
  customer?: BannerCustomerResolver;
  cors?: MiddlewareHandler<AppEnv>;
}

const BannersQuery = z
  .object({ placement: z.enum(['top_bar', 'popup', 'section']).optional() })
  .strict();

const NO_STORE = 'private, no-store';

export function createCustomerBannerRoutes(deps: CustomerBannerDeps = {}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const resolver = deps.customer ?? NO_BANNER_CUSTOMER;

  if (deps.cors) routes.use('/me/banners/*', deps.cors);

  routes.get('/me/banners', async (c) => {
    const customer = await resolver(c);
    const { placement } = readQuery(c, BannersQuery);
    const banners = await listBannersForViewer(currentDb(c), {
      now: Date.now(),
      placement,
      viewer: viewerOf(customer),
    });
    c.header('cache-control', NO_STORE);
    return c.json({ banners });
  });

  routes.post('/me/banners/:id/seen', async (c) => {
    const customer = await resolver(c);
    const { clicked } = await readJson(c, z.object({ clicked: z.boolean() }).strict());
    if (customer) {
      await recordBannerView(currentDb(c), {
        bannerId: pathParam(c, 'id'),
        customerId: customer.id,
        clicked,
        now: Date.now(),
      });
    }
    return c.json({ ok: true });
  });

  return routes;
}
