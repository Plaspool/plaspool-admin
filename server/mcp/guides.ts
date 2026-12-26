import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { currentDb, currentUser } from '../app-env';
import type { AppEnv } from '../app-env';
import type { Db } from '../db/client';
import { pathParam } from '../middleware/errors';
import { requireAuth } from '../middleware/session';
import { NotFoundError } from '../repo/errors';
import type { Guide } from '../../shared/guides';

const TTL_MS = 7 * 24 * 60 * 60_000;

export async function saveGuide(db: Db, userId: string, guide: Omit<Guide, 'id'>): Promise<Guide> {
  const id = `gde_${randomBytes(12).toString('hex')}`;
  const now = Date.now();
  await db.execute(sql`
    INSERT INTO mcp_guides (id, user_id, guide, created_at, expires_at)
    VALUES (${id}, ${userId}::uuid, ${JSON.stringify(guide)}::jsonb, ${now}, ${now + TTL_MS})`);
  await db.execute(sql`DELETE FROM mcp_guides WHERE expires_at <= ${now}`).catch(() => undefined);
  return { id, ...guide };
}

export function createGuideRoutes(): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.get('/guides/:id', requireAuth(), async (c) => {
    const id = pathParam(c, 'id');
    const res = await currentDb(c).execute(sql`
      SELECT guide FROM mcp_guides
       WHERE id = ${id} AND user_id = ${currentUser(c).id}::uuid AND expires_at > ${Date.now()}`);
    const raw = res.rows[0]?.guide;
    if (!raw) throw new NotFoundError(id);
    return c.json({ guide: { id, ...((typeof raw === 'string' ? JSON.parse(raw) : raw) as object) } });
  });
  return routes;
}
