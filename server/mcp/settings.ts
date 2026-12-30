import { sql } from 'drizzle-orm';
import type { Db } from '../db/client';

export async function getFullWrite(db: Db): Promise<boolean> {
  const res = await db.execute(sql`SELECT full_write FROM mcp_settings WHERE id = 'main'`);
  return res.rows[0]?.full_write === true;
}

export async function setFullWrite(db: Db, on: boolean, userId: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO mcp_settings (id, full_write, updated_at, updated_by)
    VALUES ('main', ${on}, ${Date.now()}, ${userId}::uuid)
    ON CONFLICT (id) DO UPDATE
       SET full_write = excluded.full_write, updated_at = excluded.updated_at, updated_by = excluded.updated_by`);
}
