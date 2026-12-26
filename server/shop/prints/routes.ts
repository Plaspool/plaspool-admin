import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import type { Context } from 'hono';
import { currentDb, currentUser } from '../../app-env';
import type { AppEnv } from '../../app-env';
import type { Mailer } from '../../mail/port';
import { internalCaller } from '../../mcp/internal';
import { pathParam, readJson, readQuery, str } from '../../middleware/errors';
import { clientIp, limit } from '../../middleware/ratelimit';
import { requireAdmin, requireAuth } from '../../middleware/session';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { deleteObject, headObject, presignGet, presignPut } from '../../storage/r2';
import { getCustomer } from '../cart/identity/customers';
import {
  MAX_PRINT_FILE_BYTES, PRINT_FILE_TYPES, PRINT_STATUSES,
  attachFile, getPrint, getPrintByLink, listPrints, movePrint, quotePrint,
} from './repo';
import { customerPrint, mailCustomerQuote, mailStaffAboutPrint, payForPrint } from './service';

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

/**
 * The customer's private link. Holding it is the authority, so these routes sit
 * above the origin guard: a person's browser and an agent's `curl` both use them.
 */
export function createPrintLinkRoutes(app: () => Hono<AppEnv>, mailer: Mailer): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const base = '/prints/link/:link';
  routes.use('/prints/link/*', cors({ origin: '*', allowMethods: ['GET', 'PUT', 'POST'] }));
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
    if (size > MAX_PRINT_FILE_BYTES) return c.json({ error: 'payload_too_large' }, 413);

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
    if (print.status === 'awaiting_file') later(c, mailStaffAboutPrint(db, mailer, updated));
    return c.json({ print: customerPrint(updated) });
  });

  routes.post(`${base}/pay`, async (c) => {
    const db = currentDb(c);
    const print = await getPrintByLink(db, pathParam(c, 'link'));
    const customer = await getCustomer(db, print.customerId);
    if (!customer) throw new NotFoundError('print');
    const payment = await payForPrint(db, internalCaller(app(), { db, customer }, c.env, execCtx(c)), print);
    return c.json({ url: payment.url });
  });
  return routes;
}

export function createPrintAdminRoutes(mailer: Mailer): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  const base = '/shop/admin/prints';
  const staffView = ({ fileKey, cartId: _cart, variantId: _variant, ...print }: Awaited<ReturnType<typeof getPrint>>) => ({
    ...print,
    hasFile: fileKey !== null,
  });

  routes.get(base, requireAuth(), async (c) => {
    const q = readQuery(c, z.object({ status: z.enum(PRINT_STATUSES).optional() }).strict());
    return c.json({ items: (await listPrints(currentDb(c), { status: q.status, limit: 200 })).map(staffView) });
  });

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
          note: str().trim().max(1000).optional(),
        })
        .strict(),
    );
    const { print, link } = await quotePrint(db, await getPrint(db, pathParam(c, 'id')), {
      amount: body.amountMinor,
      weightGrams: body.weightGrams,
      note: body.note || null,
      actor: currentUser(c),
    });
    await mailCustomerQuote(mailer, print, link);
    return c.json({ print: staffView(print) });
  });

  routes.patch(`${base}/:id`, requireAuth(), async (c) => {
    const db = currentDb(c);
    const { status } = await readJson(c, z.object({ status: z.enum(['printing', 'done', 'declined']) }).strict());
    return c.json({ print: staffView(await movePrint(db, await getPrint(db, pathParam(c, 'id')), status)) });
  });
  return routes;
}
