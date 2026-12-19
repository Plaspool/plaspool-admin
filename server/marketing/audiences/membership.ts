import { sql } from 'drizzle-orm';
import { MAX_QUERY_LENGTH } from '../ledger/repo';
import type { Db } from '../../db/client';

export interface AudienceViewer {
  readonly customerId: string;
  readonly email: string | null;
}

export function viewerOf(
  customer: { id: string; email: string | null } | null,
): AudienceViewer | null {
  return customer === null ? null : { customerId: customer.id, email: customer.email };
}

const TRIM_CODES = [32, 9, 13, 10, 160] as const;

const TRIM_SET = TRIM_CODES.map((code) => `chr(${code})`).join(' || ');
const TRIM_RE = ((set) => new RegExp(`^[${set}]+|[${set}]+$`, 'g'))(
  TRIM_CODES.map((code) => String.fromCharCode(code)).join(''),
);

const ORDER_ADDRESS = sql.raw(`lower(btrim(o.email, ${TRIM_SET}))`);

function foldOrNull(value: string | null): string | null {
  if (value === null) return null;
  const folded = value.trim().toLowerCase();
  if (folded === '' || folded.length > MAX_QUERY_LENGTH) return null;
  return folded;
}

function foldToColumn(value: string): string {
  return value.replace(TRIM_RE, '').toLowerCase();
}

export async function inAudience(
  db: Db,
  audienceId: string,
  viewer: AudienceViewer | null,
): Promise<boolean> {
  const id = viewer?.customerId ?? null;
  const raw = viewer?.email ?? null;
  const email = foldOrNull(raw);
  const orderEmail = raw === null || email === null ? null : foldToColumn(raw);

  const signedIn = id === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM shop_customers c WHERE c.id = ${id})`;

  const notEducator = id === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM shop_customers c
                   WHERE c.id = ${id} AND c.is_educator = FALSE)`;

  const subscribed = email === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM email_subscribers s
                   WHERE s.email = ${email} AND s.unsubscribed_at IS NULL)`;

  const notSubscribed = email === null
    ? sql`false`
    : sql`NOT EXISTS (SELECT 1 FROM email_subscribers s
                       WHERE s.email = ${email} AND s.unsubscribed_at IS NULL)`;

  const hasBasket = id === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM shop_carts k
                    JOIN shop_cart_lines l ON l.cart_id = k.id
                   WHERE k.customer_id = ${id} AND k.status = 'open')`;

  const hasOrdered = id === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM shop_orders o
                   WHERE o.status IN ('paid', 'fulfilled', 'partially_refunded')
                     AND (o.customer_id = ${id}
                          OR ${email === null ? sql`false` : sql`${ORDER_ADDRESS} = ${orderEmail}`}))`;

  const member = email === null
    ? sql`false`
    : sql`EXISTS (SELECT 1 FROM marketing_audience_members m
                   WHERE m.audience_id = a.id AND m.email = ${email})`;

  const res = await db.execute(sql`
    SELECT 1
      FROM marketing_audiences a
     WHERE a.id = ${audienceId}
       AND (
                a.kind = 'everyone'
             OR (a.kind = 'signed_in'              AND ${signedIn})
             OR (a.kind = 'signed_in_not_educator' AND ${notEducator})
             OR (a.kind = 'subscribed'             AND ${subscribed})
             OR (a.kind = 'not_subscribed'         AND ${notSubscribed})
             OR (a.kind = 'has_basket'             AND ${hasBasket})
             OR (a.kind = 'has_ordered'            AND ${hasOrdered})
             OR ${member}
           )
     LIMIT 1`);

  return res.rows.length > 0;
}
