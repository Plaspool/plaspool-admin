import { createHmac, randomBytes, randomInt } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import type { AuthUser } from '../../../shared/types';
import { toEpochMs } from '../../db/client';
import type { Db } from '../../db/client';
import { getEnv } from '../../env';
import { str } from '../../middleware/errors';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { CUSTOM_PRINT_PRODUCT_ID } from '../catalog/custom-print';
import { setPrice } from '../catalog/prices';
import { createVariant, updateVariant } from '../catalog/variants';

export const PRINT_FILE_TYPES = ['stl', '3mf', 'obj', 'step', 'stp'] as const;

const PRINT_STATUSES = [
  'awaiting_file', 'submitted', 'quoted', 'printing', 'done', 'declined', 'cancelled',
] as const;
export type PrintStatus = (typeof PRINT_STATUSES)[number];

export const PrintSpec = z
  .object({
    name: str().trim().min(1).max(100).describe('Short name for the item, e.g. "Laptop stand bracket"'),
    material: str().trim().min(1).max(40).describe('Usually PLA, PETG, ABS, ASA or TPU. Use "Not sure" to let the shop advise'),
    colour: str().trim().min(1).max(60),
    quantity: z.number().int().min(1).max(1000),
    size: str().trim().min(1).max(200).describe('Finished size or scale, with units, e.g. "120 x 40 x 15 mm" or "as modelled, file is in mm"'),
    strength: z.enum(['light', 'standard', 'strong', 'solid']).default('standard').describe('Infill: light 10%, standard 20%, strong 50%, solid 100%'),
    quality: z.enum(['draft', 'standard', 'fine']).default('standard').describe('Layer height: draft 0.28 mm, standard 0.2 mm, fine 0.12 mm'),
    purpose: str().trim().max(500).optional().describe('What it is for: load, heat, outdoors, food contact, fit with other parts'),
    neededBy: str().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Date it is needed, YYYY-MM-DD'),
    notes: str().trim().max(2000).optional(),
    modelUrl: z.url({ protocol: /^https$/ }).max(1000).optional().describe('Public https link to the model, only if the customer cannot upload the file'),
  })
  .strict();
export type PrintSpec = z.infer<typeof PrintSpec>;

/** Where a job is in the queue. Everything after payment that the order already knows is read from the order. */
export type PrintStage = PrintStatus | 'paid' | 'shipped' | 'delivered';

export interface PrintRequest {
  id: string;
  reference: string;
  customerId: string;
  customerEmail: string | null;
  status: PrintStatus;
  stage: PrintStage;
  link: string;
  spec: PrintSpec;
  address: Record<string, unknown>;
  fileKey: string | null;
  fileName: string | null;
  fileSize: number | null;
  quoteAmount: number | null;
  quoteNote: string | null;
  quoteWeight: number | null;
  leadDays: number | null;
  staffNote: string;
  variantId: string | null;
  cartId: string | null;
  orderId: string | null;
  orderNumber: string | null;
  createdAt: number;
  updatedAt: number;
}

const json = <T>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) : value) as T;
const text = (value: unknown): string | null => (value == null ? null : String(value));
const linkHash = (token: string) =>
  createHmac('sha256', getEnv().SESSION_SECRET).update(`print:${token}`).digest('hex');
/* Derived from the id, so the same link can be shown again without storing it. */
const linkFor = (id: string) =>
  createHmac('sha256', getEnv().SESSION_SECRET).update(`print-link:${id}`).digest('base64url').slice(0, 32);

function stageOf(row: Record<string, unknown>): PrintStage {
  const status = String(row.status) as PrintStatus;
  if (row.order_id == null) return status;
  if (row.delivered === true) return 'delivered';
  if (row.shipped === true) return 'shipped';
  return status === 'quoted' ? 'paid' : status;
}

function toRequest(row: Record<string, unknown>): PrintRequest {
  return {
    id: String(row.id),
    reference: String(row.reference),
    customerId: String(row.customer_id),
    customerEmail: text(row.customer_email),
    status: String(row.status) as PrintStatus,
    stage: stageOf(row),
    link: linkFor(String(row.id)),
    spec: json<PrintSpec>(row.spec),
    address: json<Record<string, unknown>>(row.address),
    fileKey: text(row.file_key),
    fileName: text(row.file_name),
    fileSize: row.file_size == null ? null : Number(row.file_size),
    quoteAmount: row.quote_amount == null ? null : Number(row.quote_amount),
    quoteNote: text(row.quote_note),
    quoteWeight: row.quote_weight == null ? null : Number(row.quote_weight),
    leadDays: row.lead_days == null ? null : Number(row.lead_days),
    staffNote: String(row.staff_note ?? ''),
    variantId: text(row.variant_id),
    cartId: text(row.cart_id),
    orderId: text(row.order_id),
    orderNumber: text(row.order_number),
    createdAt: toEpochMs(row.created_at),
    updatedAt: toEpochMs(row.updated_at),
  };
}

const SELECT = sql`
  SELECT r.*, c.email AS customer_email, ord.*
    FROM shop_print_requests r
    JOIN shop_customers c ON c.id = r.customer_id
    LEFT JOIN LATERAL (
      SELECT o.id AS order_id, o.order_number,
             EXISTS (SELECT 1 FROM shop_fulfillments f WHERE f.order_id = o.id AND f.status = 'delivered') AS delivered,
             (o.status = 'fulfilled' OR
              EXISTS (SELECT 1 FROM shop_fulfillments f WHERE f.order_id = o.id AND f.status = 'shipped')) AS shipped
        FROM shop_order_lines l JOIN shop_orders o ON o.id = l.order_id
       WHERE l.sku LIKE r.reference || '-%' AND o.status NOT IN ('cancelled', 'refunded')
       LIMIT 1) ord ON true`;

export async function createPrint(
  db: Db,
  a: { customerId: string; spec: PrintSpec; address: Record<string, unknown> },
): Promise<{ id: string; reference: string; link: string }> {
  const now = Date.now();
  const id = `prq_${randomBytes(12).toString('hex')}`;
  const link = linkFor(id);
  const alphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  const reference = `P3D-${Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('')}`;
  await db.execute(sql`
    INSERT INTO shop_print_requests (id, reference, customer_id, status, spec, address, link_hash, created_at, updated_at)
    VALUES (${id}, ${reference}, ${a.customerId}, ${a.spec.modelUrl ? 'submitted' : 'awaiting_file'},
            ${JSON.stringify(a.spec)}::jsonb, ${JSON.stringify(a.address)}::jsonb, ${linkHash(link)}, ${now}, ${now})`);
  return { id, reference, link };
}

export async function listPrints(
  db: Db,
  a: { customerId?: string; status?: PrintStatus; limit?: number } = {},
): Promise<PrintRequest[]> {
  const res = await db.execute(sql`
    ${SELECT}
     WHERE (${a.customerId ?? null}::text IS NULL OR r.customer_id = ${a.customerId ?? null})
       AND (${a.status ?? null}::text IS NULL OR r.status = ${a.status ?? null})
     ORDER BY r.created_at DESC LIMIT ${a.limit ?? 50}`);
  return res.rows.map(toRequest);
}

/** By id or reference. `customerId` narrows it to that customer's own. */
export async function getPrint(db: Db, key: string, customerId?: string): Promise<PrintRequest> {
  const res = await db.execute(sql`
    ${SELECT} WHERE (r.id = ${key} OR r.reference = ${key.toUpperCase()})
      AND (${customerId ?? null}::text IS NULL OR r.customer_id = ${customerId ?? null})`);
  if (!res.rows[0]) throw new NotFoundError(key);
  return toRequest(res.rows[0]);
}

export async function getPrintByLink(db: Db, link: string): Promise<PrintRequest> {
  const res = await db.execute(sql`${SELECT} WHERE r.link_hash = ${linkHash(link)}`);
  if (!res.rows[0]) throw new NotFoundError('print');
  return toRequest(res.rows[0]);
}

/** Requests made before links were derived still hold a random one, so point them at theirs. */
export async function claimLinks(db: Db, prints: PrintRequest[]): Promise<void> {
  if (prints.length === 0) return;
  const rows = sql.join(prints.map((p) => sql`(${p.id}::text, ${linkHash(p.link)}::text)`), sql`, `);
  await db.execute(sql`
    UPDATE shop_print_requests r SET link_hash = v.hash
      FROM (VALUES ${rows}) AS v(id, hash) WHERE r.id = v.id AND r.link_hash <> v.hash`);
}

export async function setPrintAddress(db: Db, id: string, address: object): Promise<void> {
  await db.execute(sql`UPDATE shop_print_requests SET address = ${JSON.stringify(address)}::jsonb WHERE id = ${id}`);
}

export async function setStaffNote(db: Db, id: string, note: string): Promise<void> {
  await db.execute(sql`UPDATE shop_print_requests SET staff_note = ${note} WHERE id = ${id}`);
}

export const NOT_SURE = 'Not sure';

const Size = z.number().min(10).max(3000);
export const PrintOptions = z
  .object({
    /** Hidden takes every trace of 3D printing off the shop. Paused shows the page but takes no new requests. */
    page: z.enum(['hidden', 'open', 'paused']),
    materials: z
      .array(
        z
          .object({
            name: str().trim().min(1).max(40),
            on: z.boolean(),
            /** Colours this material does not come in. */
            without: z.array(str().max(60)).max(40),
          })
          .strict(),
      )
      .max(20),
    notSure: z.boolean(),
    colours: z
      .array(z.object({ name: str().trim().min(1).max(60), hex: str().regex(/^#[0-9a-f]{6}$/i), on: z.boolean() }).strict())
      .max(40),
    otherColours: z.boolean(),
    /** The biggest print in mm: length, width, height. */
    maxSize: z.tuple([Size, Size, Size]).nullable(),
  })
  .strict();
export type PrintOptions = z.infer<typeof PrintOptions>;

export interface PrintSettings extends PrintOptions {
  maxFileMb: number;
  turnaround: string;
  revision: number;
}

const COLOURS: [string, string][] = [
  ['Black', '#1d1d20'], ['White', '#f4f3ef'], ['Grey', '#8b8d93'], ['Red', '#d0252c'], ['Orange', '#f2741f'],
  ['Yellow', '#f5c518'], ['Green', '#2f9e4f'], ['Blue', '#1f5fd0'], ['Purple', '#6b3fb5'], ['Pink', '#ee6fa3'],
  ['Brown', '#70452b'], ['Clear', '#dfe8ee'],
];

export async function getPrintSettings(db: Db): Promise<PrintSettings> {
  const row = (await db.execute(sql`SELECT * FROM shop_print_settings WHERE id = 'main'`)).rows[0];
  const names = row ? json<string[]>(row.materials) : [];
  return {
    /* Until someone chooses, only the staging shop shows the page. */
    page: getEnv().APP_ORIGINS.includes('//dev.plaspool.com') ? 'open' : 'hidden',
    materials: names.map((name) => ({ name, on: true, without: [] })),
    notSure: true,
    colours: COLOURS.map(([name, hex]) => ({ name, hex, on: true })),
    otherColours: true,
    maxSize: null,
    ...(row ? json<Partial<PrintOptions>>(row.options) : {}),
    maxFileMb: Number(row?.max_file_mb ?? 95),
    turnaround: String(row?.turnaround ?? ''),
    revision: Number(row?.revision ?? 0),
  };
}

export async function savePrintSettings(db: Db, next: PrintSettings, actorId: string): Promise<boolean> {
  const { maxFileMb, turnaround, revision, ...options } = next;
  const res = await db.execute(sql`
    UPDATE shop_print_settings
       SET enabled = ${options.page === 'open'}, max_file_mb = ${maxFileMb},
           materials = ${JSON.stringify(options.materials.filter((m) => m.on).map((m) => m.name))}::jsonb,
           options = ${JSON.stringify(options)}::jsonb,
           turnaround = ${turnaround}, revision = revision + 1, updated_at = ${Date.now()}, updated_by = ${actorId}::uuid
     WHERE id = 'main' AND revision = ${revision} RETURNING 1`);
  return res.rows.length > 0;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** The material as the shop spells it, or what to tell the customer. */
export function inStock(settings: PrintSettings, spec: PrintSpec): { material: string } | { error: string; detail: string } {
  const offered = settings.materials.filter((m) => m.on);
  const material = offered.find((m) => same(m.name, spec.material));
  if (!material && !(settings.notSure && same(NOT_SURE, spec.material))) {
    const names = [...offered.map((m) => m.name), ...(settings.notSure ? [NOT_SURE] : [])];
    return { error: 'material', detail: `Choose one of: ${names.join(', ')}.` };
  }
  const comesIn = (name: string) => !material?.without.some((w) => same(w, name));
  const listed = settings.colours.find((c) => same(c.name, spec.colour));
  if (listed ? !listed.on || !comesIn(listed.name) : !settings.otherColours) {
    const names = settings.colours.filter((c) => c.on && comesIn(c.name)).map((c) => c.name);
    return {
      error: 'colour',
      detail: `We don't have ${spec.colour}${material ? ` in ${material.name}` : ''} right now.${names.length ? ` Choose one of: ${names.join(', ')}.` : ''}`,
    };
  }
  return { material: material?.name ?? NOT_SURE };
}

export async function attachFile(
  db: Db,
  id: string,
  file: { key: string; name: string; size: number },
): Promise<boolean> {
  const res = await db.execute(sql`
    UPDATE shop_print_requests
       SET file_key = ${file.key}, file_name = ${file.name}, file_size = ${file.size},
           status = 'submitted', updated_at = ${Date.now()}
     WHERE id = ${id} AND status IN ('awaiting_file', 'submitted') RETURNING 1`);
  return res.rows.length > 0;
}

export async function setPrintCart(db: Db, id: string, cartId: string): Promise<void> {
  await db.execute(sql`UPDATE shop_print_requests SET cart_id = ${cartId} WHERE id = ${id}`);
}

const MOVES: Partial<Record<PrintStatus, readonly PrintStatus[]>> = {
  printing: ['quoted'],
  done: ['printing'],
  declined: ['awaiting_file', 'submitted', 'quoted'],
  cancelled: ['awaiting_file', 'submitted', 'quoted'],
};

export async function movePrint(db: Db, print: PrintRequest, to: PrintStatus, note?: string): Promise<PrintRequest> {
  const paid = print.orderNumber !== null;
  if (!MOVES[to]?.includes(print.status)) throw new BadRequestError('status');
  if (to === 'printing' && !paid) throw new BadRequestError('not_paid');
  if ((to === 'declined' || to === 'cancelled') && paid) throw new BadRequestError('already_paid');
  const moved = await db.execute(sql`
    UPDATE shop_print_requests
       SET status = ${to}, quote_note = COALESCE(${note ?? null}::text, quote_note), updated_at = ${Date.now()}
     WHERE id = ${print.id} AND status = ${print.status} RETURNING 1`);
  if (moved.rows.length === 0) throw new BadRequestError('status');
  if (print.variantId && (to === 'declined' || to === 'cancelled')) await retire(db, print.variantId);
  return getPrint(db, print.id);
}

async function retire(db: Db, variantId: string): Promise<void> {
  await db.execute(sql`UPDATE shop_variants SET status = 'discontinued' WHERE id = ${variantId}`);
}

/** Prices the job. The price lives on a hidden variant so checkout, payment and orders treat it like any sale. */
export async function quotePrint(
  db: Db,
  print: PrintRequest,
  a: { amount: number; weightGrams: number; leadDays: number | null; note: string | null; actor: AuthUser },
): Promise<PrintRequest> {
  if (print.orderNumber) throw new BadRequestError('already_paid');
  if (print.status !== 'submitted' && print.status !== 'quoted') throw new BadRequestError('status');
  const now = Date.now();
  await db.execute(sql`
    INSERT INTO shop_products (id, title, description, description_text, status, category,
                               created_at, updated_at, published_at, author_id, revision, bulk_discount_enabled)
    VALUES (${CUSTOM_PRINT_PRODUCT_ID}, 'Custom 3D print', '{"type":"doc","content":[]}'::jsonb, '', 'active', '',
            ${now}, ${now}, ${now}, ${a.actor.id}::uuid, 1, false)
    ON CONFLICT (id) DO NOTHING`);
  const sku = `${print.reference}-${now.toString(36).toUpperCase()}`;
  const variant = await createVariant(
    db,
    CUSTOM_PRINT_PRODUCT_ID,
    {
      sku,
      optionValues: { Print: print.spec.name, Quote: sku },
      weightGrams: a.weightGrams,
      onHand: 0,
      backorderable: true,
    },
    a.actor,
  );
  await setPrice(db, variant.id, { amount: a.amount, currency: 'NGN' });
  const res = await db.execute(sql`
    UPDATE shop_print_requests
       SET status = 'quoted', quote_amount = ${a.amount}, quote_note = ${a.note},
           quote_weight = ${a.weightGrams}, lead_days = ${a.leadDays}, variant_id = ${variant.id},
           cart_id = NULL, link_hash = ${linkHash(print.link)}, updated_at = ${now}
     WHERE id = ${print.id} AND status = ${print.status}
       AND variant_id IS NOT DISTINCT FROM ${print.variantId} RETURNING 1`);
  if (res.rows.length === 0) {
    await retire(db, variant.id);
    throw new BadRequestError('status');
  }
  if (print.variantId) await updateVariant(db, print.variantId, { status: 'discontinued' });
  return getPrint(db, print.id);
}
