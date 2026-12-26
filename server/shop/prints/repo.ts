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
/* Cloudflare refuses a request body over 100 MB before the Worker sees it. */
export const MAX_PRINT_FILE_BYTES = 95 * 1024 * 1024;

export const PRINT_STATUSES = [
  'awaiting_file', 'submitted', 'quoted', 'printing', 'done', 'declined', 'cancelled',
] as const;
export type PrintStatus = (typeof PRINT_STATUSES)[number];

export const PrintSpec = z
  .object({
    name: str().trim().min(1).max(100).describe('Short name for the item, e.g. "Laptop stand bracket"'),
    material: z.enum(['PLA', 'PETG', 'ABS', 'ASA', 'TPU', 'Not sure']).describe('Use "Not sure" to let the shop advise'),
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

export interface PrintRequest {
  id: string;
  reference: string;
  customerId: string;
  customerEmail: string | null;
  status: PrintStatus;
  spec: PrintSpec;
  address: Record<string, unknown>;
  fileKey: string | null;
  fileName: string | null;
  fileSize: number | null;
  quoteAmount: number | null;
  quoteNote: string | null;
  variantId: string | null;
  cartId: string | null;
  orderNumber: string | null;
  createdAt: number;
}

const json = <T>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) : value) as T;
const text = (value: unknown): string | null => (value == null ? null : String(value));
const linkHash = (token: string) =>
  createHmac('sha256', getEnv().SESSION_SECRET).update(`print:${token}`).digest('hex');
const newLink = () => randomBytes(24).toString('base64url');

function toRequest(row: Record<string, unknown>): PrintRequest {
  return {
    id: String(row.id),
    reference: String(row.reference),
    customerId: String(row.customer_id),
    customerEmail: text(row.customer_email),
    status: String(row.status) as PrintStatus,
    spec: json<PrintSpec>(row.spec),
    address: json<Record<string, unknown>>(row.address),
    fileKey: text(row.file_key),
    fileName: text(row.file_name),
    fileSize: row.file_size == null ? null : Number(row.file_size),
    quoteAmount: row.quote_amount == null ? null : Number(row.quote_amount),
    quoteNote: text(row.quote_note),
    variantId: text(row.variant_id),
    cartId: text(row.cart_id),
    orderNumber: text(row.order_number),
    createdAt: toEpochMs(row.created_at),
  };
}

const SELECT = sql`
  SELECT r.*, c.email AS customer_email,
         (SELECT o.order_number FROM shop_order_lines l JOIN shop_orders o ON o.id = l.order_id
           WHERE l.sku LIKE r.reference || '-%' AND o.status NOT IN ('cancelled', 'refunded') LIMIT 1) AS order_number
    FROM shop_print_requests r JOIN shop_customers c ON c.id = r.customer_id`;

export async function createPrint(
  db: Db,
  a: { customerId: string; spec: PrintSpec; address: Record<string, unknown> },
): Promise<{ id: string; reference: string; link: string }> {
  const now = Date.now();
  const id = `prq_${randomBytes(12).toString('hex')}`;
  const link = newLink();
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

/** Only the hash is stored, so showing the link again means minting a new one. */
export async function renewLink(db: Db, id: string): Promise<string> {
  const link = newLink();
  await db.execute(sql`UPDATE shop_print_requests SET link_hash = ${linkHash(link)} WHERE id = ${id}`);
  return link;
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

export async function movePrint(db: Db, print: PrintRequest, to: PrintStatus): Promise<PrintRequest> {
  const paid = print.orderNumber !== null;
  if (!MOVES[to]?.includes(print.status)) throw new BadRequestError('status');
  if (to === 'printing' && !paid) throw new BadRequestError('not_paid');
  if ((to === 'declined' || to === 'cancelled') && paid) throw new BadRequestError('already_paid');
  await db.execute(sql`
    UPDATE shop_print_requests SET status = ${to}, updated_at = ${Date.now()}
     WHERE id = ${print.id} AND status = ${print.status}`);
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
  a: { amount: number; weightGrams: number; note: string | null; actor: AuthUser },
): Promise<{ print: PrintRequest; link: string }> {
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
  const link = newLink();
  const res = await db.execute(sql`
    UPDATE shop_print_requests
       SET status = 'quoted', quote_amount = ${a.amount}, quote_note = ${a.note}, variant_id = ${variant.id},
           cart_id = NULL, link_hash = ${linkHash(link)}, updated_at = ${now}
     WHERE id = ${print.id} AND status = ${print.status}
       AND variant_id IS NOT DISTINCT FROM ${print.variantId} RETURNING 1`);
  if (res.rows.length === 0) {
    await retire(db, variant.id);
    throw new BadRequestError('status');
  }
  if (print.variantId) await updateVariant(db, print.variantId, { status: 'discontinued' });
  return { print: await getPrint(db, print.id), link };
}
