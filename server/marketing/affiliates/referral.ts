import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { getEnv } from '../../env';
import type { Db } from '../../db/client';

/*
 * Who may use an affiliate's link, and which sales a person should look at.
 *
 * Refused outright only on things that belong to one person: their account, email, phone number or
 * this browser's own id. The same kind of phone on the same network is only a doubt, because two
 * strangers with the same iPhone on MTN look exactly like that. A doubt never touches the buyer's
 * price. It holds the affiliate's points until staff decide.
 */

const DAY = 86_400_000;
const LOOK_BACK = 30 * DAY;
const BUSY_NETWORK = 3;

export const DeviceBody = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
    browser: z.string().min(1).max(600),
  })
  .strict();

export interface Device {
  id: string;
  browser: string;
  network: string | null;
}

export type Doubt = 'affiliate_phone' | 'affiliate_browser' | 'repeat_browser' | 'busy_network' | 'no_device';

const mark = (kind: string, value: string) =>
  createHmac('sha256', getEnv().SESSION_SECRET).update(`affiliate-${kind}:${value}`).digest('hex').slice(0, 32);

/** Only marks are kept. The address and the browser's details are not stored. */
export const readDevice = (body: z.infer<typeof DeviceBody>, ip: string): Device => ({
  id: body.id,
  browser: mark('browser', body.browser),
  network: ip === 'unknown' ? null : mark('network', ip),
});

/** ada.obi+shop@gmail.com and adaobi@gmail.com are one inbox. */
function mailbox(email: string | null): string | null {
  const [name, host] = (email ?? '').trim().toLowerCase().split('@');
  if (!name || !host) return null;
  const plain = name.split('+')[0]!;
  return host === 'gmail.com' || host === 'googlemail.com' ? `${plain.replace(/\./g, '')}@gmail.com` : `${plain}@${host}`;
}

const list = (values: (string | null)[]) => sql`ARRAY[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::text[]`;
const text = (value: unknown) => (value == null || value === '' ? null : String(value));

export interface Referral {
  affiliate: string;
  /** The buyer's emails as typed, then as inboxes. */
  buyerKeys: string[];
  customerId: string | null;
  phone: string | null;
  device: Device | null;
}

/** The affiliate whose link this basket came through, or null when it cannot be used by this buyer. */
export async function readReferral(
  db: Db,
  a: { cartId: string; orderId?: string; email?: string | null; customerId?: string | null },
): Promise<Referral | null> {
  const found = await db.execute(sql`
    SELECT a.email AS affiliate, c.referral_device AS device, c.email, c.delivery_email, c.customer_id, ad.phone,
           (SELECT email FROM shop_customers WHERE id = COALESCE(${a.customerId ?? null}::text, c.customer_id)) AS account_email
      FROM shop_carts c
      JOIN marketing_affiliates a ON a.code = c.referral_code
      JOIN marketing_promotion_grants g
        ON g.promotion_id = 'prm_affiliate' AND g.customer_email = a.email AND g.status = 'approved'
      LEFT JOIN shop_addresses ad ON ad.cart_id = c.id AND ad.kind = 'shipping'
     WHERE c.id = ${a.cartId}`);
  const row = found.rows[0];
  if (!row) return null;

  const affiliate = String(row.affiliate);
  const typed = [text(a.email), text(row.email), text(row.delivery_email), text(row.account_email)].map((e) => e?.trim().toLowerCase() ?? null);
  const buyerKeys = [...new Set([...typed, ...typed.map(mailbox)].filter((e): e is string => !!e))];
  const digits = String(row.phone ?? '').replace(/\D/g, '');
  const stored = (typeof row.device === 'string' ? JSON.parse(row.device) : row.device) as Device | null;
  const referral: Referral = {
    affiliate,
    buyerKeys,
    customerId: text(a.customerId) ?? text(row.customer_id),
    phone: digits.length >= 10 ? digits.slice(-10) : null,
    device: stored?.id ? stored : null,
  };
  if (buyerKeys.includes(affiliate) || buyerKeys.includes(mailbox(affiliate)!)) return null;

  const { customerId, phone, device } = referral;
  const barred = await db.execute(sql`
    SELECT 1 WHERE EXISTS (
        SELECT 1 FROM marketing_promotion_grants
         WHERE promotion_id = 'prm_affiliate' AND status = 'approved' AND customer_email = ANY(${list(buyerKeys)}))
      OR EXISTS (
        SELECT 1 FROM marketing_affiliate_devices WHERE email = ${affiliate} AND device_id = ${device?.id ?? null}::text)
      OR EXISTS (
        SELECT 1 FROM marketing_affiliate_uses u JOIN shop_orders o ON o.id = u.order_id
         WHERE o.status NOT IN ('cancelled', 'refunded') AND u.order_id <> ${a.orderId ?? ''}
           AND (u.buyer_keys && ${list(buyerKeys)} OR u.customer_id = ${customerId}::text
                OR u.phone = ${phone}::text OR u.device_id = ${device?.id ?? null}::text))`);
  return barred.rows.length > 0 ? null : referral;
}

/** Why staff should look at this sale before it counts, or null when nothing looks odd. */
export async function doubtAbout(db: Db, r: Referral, orderId: string, now: number): Promise<Doubt | null> {
  const { affiliate, phone, device } = r;
  if (!device) return 'no_device';
  const res = await db.execute(sql`
    SELECT EXISTS (
             SELECT 1 FROM shop_addresses ad JOIN shop_carts c ON c.id = ad.cart_id
              WHERE lower(btrim(c.email)) = ${affiliate}
                AND right(regexp_replace(COALESCE(ad.phone, ''), '\\D', '', 'g'), 10) = ${phone}::text) AS affiliate_phone,
           EXISTS (
             SELECT 1 FROM marketing_affiliate_devices
              WHERE email = ${affiliate} AND browser = ${device.browser} AND network = ${device.network}::text
                AND seen_at > ${now - LOOK_BACK}) AS affiliate_browser,
           EXISTS (
             SELECT 1 FROM marketing_affiliate_uses
              WHERE order_id <> ${orderId} AND browser = ${device.browser} AND network = ${device.network}::text
                AND created_at > ${now - LOOK_BACK}) AS repeat_browser,
           (SELECT count(*) FROM marketing_affiliate_uses
             WHERE order_id <> ${orderId} AND affiliate_email = ${affiliate} AND network = ${device.network}::text
               AND created_at > ${now - DAY}) >= ${BUSY_NETWORK} AS busy_network`);
  const seen = res.rows[0] as Record<Doubt, boolean>;
  return (['affiliate_phone', 'affiliate_browser', 'repeat_browser', 'busy_network'] as const).find((k) => seen[k]) ?? null;
}

export async function recordUse(db: Db, r: Referral, orderId: string, now: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO marketing_affiliate_uses
           (order_id, affiliate_email, buyer_keys, customer_id, phone, device_id, browser, network, created_at)
    VALUES (${orderId}, ${r.affiliate}, ${list(r.buyerKeys)}, ${r.customerId}, ${r.phone}, ${r.device?.id ?? null},
            ${r.device?.browser ?? null}, ${r.device?.network ?? null}, ${now})
    ON CONFLICT (order_id) DO NOTHING`);
}

/** So an affiliate cannot sign out and buy through their own link on the same phone. */
export async function rememberAffiliateDevice(db: Db, email: string, device: Device, now: number): Promise<void> {
  await db.execute(sql`
    INSERT INTO marketing_affiliate_devices (email, device_id, browser, network, seen_at)
    VALUES (${email}, ${device.id}, ${device.browser}, ${device.network}, ${now})
    ON CONFLICT (email, device_id) DO UPDATE
      SET browser = EXCLUDED.browser, network = EXCLUDED.network, seen_at = EXCLUDED.seen_at`);
}
