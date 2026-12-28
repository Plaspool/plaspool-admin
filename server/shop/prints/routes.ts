import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import type { Context } from 'hono';
import { currentDb, currentUser } from '../../app-env';
import type { AppEnv } from '../../app-env';
import type { Db } from '../../db/client';
import type { Mailer } from '../../mail/port';
import { CallError, internalCaller } from '../../mcp/internal';
import type { Call } from '../../mcp/internal';
import { UnauthenticatedError, pathParam, readJson, readQuery, str } from '../../middleware/errors';
import { clientIp, limit } from '../../middleware/ratelimit';
import { requireAdmin, requireAuth } from '../../middleware/session';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { deleteObject, headObject, presignGet, presignPut } from '../../storage/r2';
import { revalidateMarketing } from '../catalog/revalidate';
import { shopCors, shopPreflight } from '../cart/cors';
import { getCustomer, resolveShopCustomer } from '../cart/identity/customers';
import { Address } from '../cart/routes/checkout';
import type { ShopEnv } from '../cart/shop-env';
import {
  PRINT_FILE_TYPES, PrintOptions, PrintSpec,
  attachFile, claimLinks, createPrint, getPrint, getPrintByLink, getPrintSettings, inStock,
  listPrints, movePrint, quotePrint, savePrintSettings, setStaffNote,
} from './repo';
import type { PrintRequest } from './repo';
import {
  CheckoutChange, customerPrint, mailCustomerAboutPrint, mailStaffAboutPrint, payForPrint, printCheckout,
} from './service';
import type { PrintCheckout } from './service';

const MAX_OPEN = 10;

export function execCtx(c: Context<AppEnv>): { waitUntil(p: Promise<unknown>): void } | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

function later(c: Context<AppEnv>, work: Promise<unknown>): void {
  const safe = work.catch(() => undefined);
  execCtx(c)?.waitUntil(safe);
}

async function publicSettings(c: Context<AppEnv>) {
  const s = await getPrintSettings(currentDb(c));
  /* The upload limits stay, because customers with a request already sent can still add their file. */
  if (s.page === 'hidden') return { launched: false, enabled: false, maxFileMb: s.maxFileMb, fileTypes: PRINT_FILE_TYPES };
  const materials = s.materials.filter((m) => m.on);
  return {
    launched: true,
    enabled: s.page === 'open',
    materials: materials.map((m) => m.name),
    notSure: s.notSure,
    colours: s.colours.filter((colour) => colour.on).map(({ name, hex }) => ({ name, hex })),
    without: Object.fromEntries(materials.map((m) => [m.name, m.without])),
    otherColours: s.otherColours,
    maxSize: s.maxSize,
    maxFileMb: s.maxFileMb,
    turnaround: s.turnaround,
    fileTypes: PRINT_FILE_TYPES,
  };
}

/** Streams the model through us, because storage does not answer browsers from another origin. */
async function modelResponse(print: PrintRequest): Promise<Response> {
  if (!print.fileKey) throw new NotFoundError('file');
  const stored = await fetch(await presignGet(print.fileKey));
  if (!stored.ok) throw new NotFoundError('file');
  return new Response(stored.body, {
    headers: {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${(print.fileName ?? 'model').replace(/"/g, '')}"`,
      'cache-control': 'private, max-age=300',
      ...(print.fileSize ? { 'content-length': String(print.fileSize) } : {}),
    },
  });
}

const checkoutView = ({ address, options, refusal, chosen, totals, promotions }: PrintCheckout) => {
  const to = address as Record<string, unknown>;
  return {
    deliverTo: [to.name, to.line1, to.city, to.region].filter(Boolean).join(', '),
    options,
    refusal,
    chosenId: chosen?.id ?? null,
    totals,
    promotions,
  };
};

/**
 * The customer's private link. Holding it is the authority, so these routes sit
 * above the origin guard: a person's browser and an agent's `curl` both use them.
 */
export function createPrintLinkRoutes(app: () => Hono<AppEnv>, mailer: Mailer): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const base = '/prints/link/:link';
  routes.use('/prints/link/*', cors({ origin: '*', allowMethods: ['GET', 'PUT', 'POST'] }));
  routes.get('/public/shop/print-settings', async (c) => {
    c.header('cache-control', 'no-store');
    c.header('access-control-allow-origin', '*');
    return c.json({ settings: await publicSettings(c) });
  });
  routes.use('/prints/link/*', async (c, next) => {
    await limit(c, `print-link:${clientIp(c)}`, 60, 60_000);
    await next();
  });

  routes.get(base, async (c) => c.json({ print: customerPrint(await getPrintByLink(currentDb(c), pathParam(c, 'link'))) }));

  routes.put(`${base}/file`, async (c) => {
    const db = currentDb(c);
    const print = await getPrintByLink(db, pathParam(c, 'link'));
    if (print.status !== 'awaiting_file' && print.status !== 'submitted') throw new BadRequestError('status');

    const name = (c.req.query('name') ?? '').replace(/[^\w. ()-]/g, '_').slice(-120);
    const type = name.split('.').pop()?.toLowerCase() ?? '';
    if (!(PRINT_FILE_TYPES as readonly string[]).includes(type)) throw new BadRequestError('file_type');
    const size = Number(c.req.header('content-length'));
    if (!Number.isInteger(size) || size <= 0) throw new BadRequestError('content_length');
    if (size > (await getPrintSettings(db)).maxFileMb * 1024 * 1024) return c.json({ error: 'payload_too_large' }, 413);

    /* Streamed straight through to storage, so a large model never sits in the Worker's memory. */
    const key = `prints/${print.id}/${randomBytes(8).toString('hex')}.${type}`;
    const put = await presignPut(key, 'application/octet-stream', size);
    const stored = await fetch(put.url, {
      method: 'PUT',
      headers: put.headers,
      body: c.req.raw.body,
      duplex: 'half',
    } as RequestInit);
    if (!stored.ok || (await headObject(key))?.contentLength !== size) {
      await deleteObject(key).catch(() => undefined);
      return c.json({ error: 'upload_failed' }, 502);
    }
    if (!(await attachFile(db, print.id, { key, name, size }))) {
      await deleteObject(key).catch(() => undefined);
      throw new BadRequestError('status');
    }
    if (print.fileKey) later(c, deleteObject(print.fileKey));
    const updated = await getPrint(db, print.id);
    if (print.status === 'awaiting_file') later(c, received(db, mailer, updated));
    return c.json({ print: customerPrint(updated) });
  });

  routes.get(`${base}/file`, async (c) => modelResponse(await getPrintByLink(currentDb(c), pathParam(c, 'link'))));

  /* Checkout acts as the customer the print belongs to. Its own refusals are passed on as they are. */
  const asOwner = async (c: Context<AppEnv>, work: (call: Call, print: PrintRequest) => Promise<Response>) => {
    const db = currentDb(c);
    const print = await getPrintByLink(db, pathParam(c, 'link'));
    const customer = await getCustomer(db, print.customerId);
    if (!customer) throw new NotFoundError('print');
    try {
      return await work(internalCaller(app(), { db, customer }, c.env, execCtx(c)), print);
    } catch (cause) {
      if (cause instanceof CallError) return c.json(cause.body as object, cause.status as 400);
      throw cause;
    }
  };

  routes.get(`${base}/checkout`, (c) =>
    asOwner(c, async (call, print) => c.json(checkoutView(await printCheckout(currentDb(c), call, print)))),
  );
  routes.put(`${base}/checkout`, async (c) => {
    const change = await readJson(c, CheckoutChange);
    return asOwner(c, async (call, print) => c.json(checkoutView(await printCheckout(currentDb(c), call, print, change))));
  });
  routes.post(`${base}/pay`, (c) =>
    asOwner(c, async (call, print) => c.json({ url: (await payForPrint(currentDb(c), call, print)).url })),
  );
  routes.post(`${base}/cancel`, async (c) => {
    const db = currentDb(c);
    const print = await getPrintByLink(db, pathParam(c, 'link'));
    return c.json({ print: customerPrint(await movePrint(db, print, 'cancelled')) });
  });
  return routes;
}

async function received(db: Db, mailer: Mailer, print: PrintRequest): Promise<void> {
  await Promise.all([mailStaffAboutPrint(db, mailer, print), mailCustomerAboutPrint(mailer, print)]);
}

/** The signed-in customer: asking for a print, and every print they asked for. */
export function createPrintCustomerRoutes(mailer: Mailer): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const path = '/shop/prints';
  routes.use(path, shopCors<AppEnv>());
  routes.options(path, (c) => shopPreflight(c as unknown as Context<ShopEnv>));

  const customerId = async (c: Context<AppEnv>) => {
    const customer = await resolveShopCustomer(c);
    if (!customer) throw new UnauthenticatedError();
    return customer.id;
  };

  routes.get(path, async (c) => {
    const db = currentDb(c);
    const id = await customerId(c);
    if ((await getPrintSettings(db)).page === 'hidden') return c.json({ prints: [] });
    const prints = await listPrints(db, { customerId: id });
    await claimLinks(db, prints);
    return c.json({ prints: prints.map((p) => ({ ...customerPrint(p), link: p.link })) });
  });

  routes.post(path, async (c) => {
    const db = currentDb(c);
    const id = await customerId(c);
    const { spec, address } = await readJson(c, z.object({ spec: PrintSpec, address: Address }).strict());
    const settings = await getPrintSettings(db);
    if (settings.page !== 'open') return c.json({ error: 'prints_closed', detail: 'PlaSpool is not taking new 3D prints right now.' }, 409);
    const stock = inStock(settings, spec);
    if ('error' in stock) return c.json(stock, 400);
    const open = (await listPrints(db, { customerId: id })).filter((p) => p.stage === 'awaiting_file' || p.stage === 'submitted');
    if (open.length >= MAX_OPEN) {
      return c.json({ error: 'too_many_open', detail: `${MAX_OPEN} requests are already waiting. Cancel one or wait for a price.` }, 409);
    }
    const created = await createPrint(db, { customerId: id, spec: { ...spec, material: stock.material }, address });
    if (spec.modelUrl) later(c, getPrint(db, created.id).then((print) => received(db, mailer, print)));
    return c.json({ reference: created.reference, link: created.link }, 201);
  });
  return routes;
}

export function createPrintAdminRoutes(mailer: Mailer): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const base = '/shop/admin/prints';
  const staffView = ({ fileKey, cartId: _cart, variantId: _variant, link: _link, ...print }: Awaited<ReturnType<typeof getPrint>>) => ({
    ...print,
    hasFile: fileKey !== null,
  });

  routes.get(base, requireAuth(), async (c) => {
    const q = readQuery(c, z.object({ status: str().max(40).optional() }).strict());
    const items = (await listPrints(currentDb(c), { limit: 300 })).map(staffView);
    return c.json({ items: q.status ? items.filter((p) => p.stage === q.status) : items });
  });

  routes.get(`${base}/settings`, requireAuth(), async (c) => c.json({ settings: await getPrintSettings(currentDb(c)) }));

  routes.put(`${base}/settings`, requireAdmin(), async (c) => {
    const db = currentDb(c);
    const next = await readJson(
      c,
      PrintOptions.extend({
          /* Cloudflare refuses a request body over 100 MB before the Worker sees it. */
          maxFileMb: z.number().int().min(1).max(95),
          turnaround: str().trim().max(120),
          revision: z.number().int(),
        }),
    );
    if (next.page === 'open') {
      if (!next.notSure && !next.materials.some((m) => m.on)) throw new BadRequestError('materials');
      if (!next.otherColours && !next.colours.some((colour) => colour.on)) throw new BadRequestError('colours');
    }
    if (!(await savePrintSettings(db, next, currentUser(c).id))) return c.json({ error: 'conflict' }, 409);
    revalidateMarketing();
    return c.json({ settings: await getPrintSettings(db) });
  });

  routes.get(`${base}/:id/file`, requireAuth(), async (c) => modelResponse(await getPrint(currentDb(c), pathParam(c, 'id'))));

  routes.get(`${base}/:id`, requireAuth(), async (c) => {
    const print = await getPrint(currentDb(c), pathParam(c, 'id'));
    return c.json({
      print: staffView(print),
      downloadUrl: print.fileKey ? await presignGet(print.fileKey) : null,
    });
  });

  routes.post(`${base}/:id/quote`, requireAdmin(), async (c) => {
    const db = currentDb(c);
    const body = await readJson(
      c,
      z
        .object({
          amountMinor: z.number().int().min(100).max(2_000_000_000),
          weightGrams: z.number().int().min(1).max(100_000),
          leadDays: z.number().int().min(1).max(180).optional(),
          note: str().trim().max(1000).optional(),
        })
        .strict(),
    );
    const print = await quotePrint(db, await getPrint(db, pathParam(c, 'id')), {
      amount: body.amountMinor,
      weightGrams: body.weightGrams,
      leadDays: body.leadDays ?? null,
      note: body.note || null,
      actor: currentUser(c),
    });
    await mailCustomerAboutPrint(mailer, print);
    return c.json({ print: staffView(print) });
  });

  routes.patch(`${base}/:id`, requireAuth(), async (c) => {
    const db = currentDb(c);
    const body = await readJson(
      c,
      z.union([
        z.object({ status: z.enum(['printing', 'done', 'declined']), note: str().trim().max(1000).optional() }).strict(),
        z.object({ staffNote: str().trim().max(4000) }).strict(),
      ]),
    );
    const print = await getPrint(db, pathParam(c, 'id'));
    if ('staffNote' in body) {
      await setStaffNote(db, print.id, body.staffNote);
      return c.json({ print: staffView({ ...print, staffNote: body.staffNote }) });
    }
    const moved = await movePrint(db, print, body.status, body.note || undefined);
    later(c, mailCustomerAboutPrint(mailer, moved));
    return c.json({ print: staffView(moved) });
  });
  return routes;
}
