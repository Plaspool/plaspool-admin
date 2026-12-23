/**
 * Web Push storage (migration 1040) against a real migrated database.
 *
 * The delivery half was deprecated when the admin moved to Cloudflare Workers —
 * `sendPushToUsers` answers zero and no transport is imported — so the send and
 * roster assertions went with it. What is left is what the table still promises.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { freshDb } from '../../test/harness';
import type { TestCtx } from '../../test/harness';

const { countPushSubscriptions, deletePushSubscription, savePushSubscription } =
  await import('./push');

let ctx: TestCtx;
const NOW = 1_780_000_000_000;

beforeAll(async () => {
  ctx = await freshDb();
});

afterAll(async () => {
  await ctx?.close();
});

async function seedUser(role: string, disabled = false): Promise<string> {
  const res = await ctx.db.execute(sql`
    INSERT INTO users (email, password_hash, display_name, role, created_at, disabled_at)
    VALUES (${`${role}-${Math.random().toString(36).slice(2)}@test.local`}, 'not-a-hash',
            ${`A ${role}`}, ${role}, ${NOW}, ${disabled ? NOW : null})
    RETURNING id`);
  return String((res.rows[0] as { id: string }).id);
}

async function device(userId: string, endpoint: string): Promise<void> {
  await savePushSubscription(
    ctx.db,
    userId,
    { endpoint, keys: { p256dh: 'p256dh-value-long-enough', auth: 'auth-val' } },
    NOW,
  );
}

beforeEach(async () => {
  await ctx.db.execute(sql`DELETE FROM shop_push_subscriptions`);
  await ctx.db.execute(sql`DELETE FROM users`);
});

describe('registering a device', () => {
  it('is idempotent on the endpoint — a browser re-subscribing is still one device', async () => {
    const user = await seedUser('owner');
    await device(user, 'https://push.test/aaa');
    await savePushSubscription(
      ctx.db,
      user,
      { endpoint: 'https://push.test/aaa', keys: { p256dh: 'rotated-key-value-x', auth: 'newauth1' } },
      NOW + 1000,
    );

    expect(await countPushSubscriptions(ctx.db, user)).toBe(1);
    const res = await ctx.db.execute(
      sql`SELECT p256dh FROM shop_push_subscriptions WHERE endpoint = 'https://push.test/aaa'`,
    );
    expect((res.rows[0] as { p256dh: string }).p256dh).toBe('rotated-key-value-x');
  });

  it('keeps one person’s phone and laptop apart', async () => {
    const user = await seedUser('owner');
    await device(user, 'https://push.test/phone');
    await device(user, 'https://push.test/laptop');
    expect(await countPushSubscriptions(ctx.db, user)).toBe(2);
  });

  it('follows whoever signed in last on a shared machine', async () => {
    const first = await seedUser('owner');
    const second = await seedUser('developer');
    await device(first, 'https://push.test/shared');
    await device(second, 'https://push.test/shared');

    expect(await countPushSubscriptions(ctx.db, first)).toBe(0);
    expect(await countPushSubscriptions(ctx.db, second)).toBe(1);
  });

  it('forgets a device on request, and says nothing changed the second time', async () => {
    const user = await seedUser('owner');
    await device(user, 'https://push.test/gone');
    expect(await deletePushSubscription(ctx.db, 'https://push.test/gone')).toBe(1);
    expect(await deletePushSubscription(ctx.db, 'https://push.test/gone')).toBe(0);
  });
});
