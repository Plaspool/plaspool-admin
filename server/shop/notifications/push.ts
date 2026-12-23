/**
 * Web Push — DEPRECATED. The transport is gone; the storage is not.
 *
 * The delivery half (`web-push`, VAPID signing, the POST to each push service)
 * was removed when the admin moved to Cloudflare Workers. Subscriptions keep
 * being registered and the tables stay, so the settings screen, the bell and the
 * email path are untouched — and a deployment can turn delivery back on without a
 * migration. `pushConfigured()` answers `false`, which is the state the client
 * already handles for a deployment with no VAPID keys.
 *
 * Every entry point here still answers with a count and never throws. The caller
 * is the commerce-event consumer, where an exception is a sweep that stops at its
 * first problem forever — the same rule `queueStaffOrderEmail` carries.
 */
import { sql } from 'drizzle-orm';
import { getEnv } from '../../env';
import { ID, newId } from './ids';
import type { Db } from '../../db/client';

/** What a browser hands us when it subscribes. Shapes fixed by the protocol. */
export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string | null;
}

/** The message a device receives. Kept small: push payloads are size-capped and
 *  everything here is re-read from the API when the notification is tapped. */
export interface PushPayload {
  title: string;
  body: string;
  /** Hash route to open — the service worker's notificationclick reads it. */
  url: string;
  /** Collapses repeats for the same subject rather than stacking them. */
  tag: string;
}

interface Vapid {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/**
 * The three variables, or `null` when push is not set up.
 *
 * READ PER CALL, NEVER AT MODULE SCOPE, matching `server/mail/resend.ts`: a
 * module-scope read makes a missing variable an import-time crash that takes
 * the whole API down instead of turning one feature off.
 */
function vapid(): Vapid | null {
  const env = getEnv();
  const publicKey = env.VAPID_PUBLIC_KEY.trim();
  const privateKey = env.VAPID_PRIVATE_KEY.trim();
  /* A subject is REQUIRED by the spec — push services reject a JWT without one
   * — but it is the one of the three a deployment is likeliest to forget, and
   * refusing to push over a missing contact address would be a worse outcome
   * than defaulting it. `mailto:` prefix added if the owner typed a bare
   * address, which is the obvious mistake. */
  const raw = env.VAPID_SUBJECT.trim();
  const subject = raw === '' ? '' : raw.includes(':') ? raw : `mailto:${raw}`;
  if (publicKey === '' || privateKey === '') return null;
  return { publicKey, privateKey, subject: subject === '' ? 'mailto:support@plaspool.com' : subject };
}

/** Whether this deployment can push at all. Deprecated: it cannot. */
export function pushConfigured(): boolean {
  return false;
}

/** The key a browser needs to subscribe, or `null` when push is not set up. */
export function pushPublicKey(): string | null {
  return vapid()?.publicKey ?? null;
}

/**
 * Register (or refresh) one device.
 *
 * UPSERT ON THE ENDPOINT, not on the person. A browser re-subscribing hands
 * back the endpoint it already has — with rotated keys, which is a thing push
 * services genuinely do — and keying on `user_id` would either duplicate the
 * device or throw away the person's other one.
 *
 * The user_id is REWRITTEN on conflict on purpose: a shared machine where one
 * colleague signs out and another signs in produces the same endpoint for a
 * different person, and the row must follow whoever is actually signed in or
 * the notifications go to the wrong inbox.
 */
export async function savePushSubscription(
  db: Db,
  userId: string,
  input: PushSubscriptionInput,
  now: number,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO shop_push_subscriptions
      (id, user_id, endpoint, p256dh, auth, user_agent, created_at)
    VALUES (${newId(ID.pushSubscription)}, ${userId}::uuid, ${input.endpoint},
            ${input.keys.p256dh}, ${input.keys.auth},
            ${input.userAgent ?? null}::text, ${now})
    ON CONFLICT (endpoint) DO UPDATE
       SET user_id    = EXCLUDED.user_id,
           p256dh     = EXCLUDED.p256dh,
           auth       = EXCLUDED.auth,
           user_agent = EXCLUDED.user_agent`);
}

/** Forget one device — the person turned notifications off, or the browser did. */
export async function deletePushSubscription(db: Db, endpoint: string): Promise<number> {
  /* RETURNING and a row count, not `rowCount`: the driver's result type here
     does not carry one, and counting what came back is the shape the rest of
     this codebase uses for the same question. */
  const res = await db.execute(
    sql`DELETE FROM shop_push_subscriptions WHERE endpoint = ${endpoint} RETURNING 1`,
  );
  return res.rows.length;
}

/** How many devices one person has registered — what the settings screen shows. */
export async function countPushSubscriptions(db: Db, userId: string): Promise<number> {
  const res = await db.execute(
    sql`SELECT count(*)::int AS n FROM shop_push_subscriptions WHERE user_id = ${userId}::uuid`,
  );
  return Number(res.rows[0]?.n ?? 0);
}

/**
 * Push one message to every device belonging to any of `userIds`.
 *
 * DEPRECATED: the transport is gone, so this delivers to none and reports zero.
 * The signature stays because `order-push.ts` and the test route call it through
 * the seam a live deployment would use. Never throws — the caller is a sweep.
 */
export async function sendPushToUsers(
  _db: Db,
  _userIds: readonly string[],
  _payload: PushPayload,
  _now: number,
): Promise<number> {
  return 0;
}
